//! Windowed Parquet reader, row-group cache, and typed column sorting.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use bytes::Bytes;
use orchid_api::{CmdError, CmdResult};
use parking_lot::Mutex;
use parquet::basic::{
    ConvertedType, DecimalType, IntType, LogicalType, TimeType, TimeUnit, TimestampType,
    Type as PhysicalType,
};
use parquet::column::reader::{ColumnReader, ColumnReaderImpl};
use parquet::data_type::{ByteArrayType, DataType, Decimal};
use parquet::file::metadata::ParquetMetaData;
use parquet::file::reader::{ChunkReader, FileReader, Length, SerializedFileReader};
use parquet::record::{Field, Row};
use parquet::schema::types::Type;

use crate::cache::LruCache;
use crate::stats::TableShape;
use crate::{
    INITIAL_WINDOW, MAX_RG_CACHE_BYTES, MAX_SINGLE_RG_BYTES, SAMPLE_ROWS, TableRow, io_err,
};

#[derive(Debug, Clone, Copy)]
enum ColFormat {
    Plain,
    Unsigned32,
    Unsigned64,
    Date,
    TimeMillis,
    TimeMicros,
    TimeNanos,
    TimestampMillis,
    TimestampMicros,
    TimestampNanos,
    Decimal { scale: i32 },
    Utf8OrBytes,
}

#[derive(Debug, Clone, Copy)]
struct ColSpec {
    optional: bool,
    fmt: ColFormat,
}

enum DecodedCol {
    I32 {
        vals: Vec<i32>,
        valid: Option<Vec<u8>>,
        fmt: ColFormat,
    },
    I64 {
        vals: Vec<i64>,
        valid: Option<Vec<u8>>,
        fmt: ColFormat,
    },
    F32 {
        vals: Vec<f32>,
        valid: Option<Vec<u8>>,
    },
    F64 {
        vals: Vec<f64>,
        valid: Option<Vec<u8>>,
    },
    Bool {
        vals: Vec<bool>,
        valid: Option<Vec<u8>>,
    },
    Bytes {
        data: Vec<u8>,
        offsets: Vec<u32>,
        valid: Option<Vec<u8>>,
        fmt: ColFormat,
    },
}

impl DecodedCol {
    fn estimated_bytes(&self) -> usize {
        let valid_len = |v: &Option<Vec<u8>>| v.as_ref().map_or(0, Vec::len);
        match self {
            DecodedCol::I32 { vals, valid, .. } => {
                vals.len() * std::mem::size_of::<i32>() + valid_len(valid)
            }
            DecodedCol::I64 { vals, valid, .. } => {
                vals.len() * std::mem::size_of::<i64>() + valid_len(valid)
            }
            DecodedCol::F32 { vals, valid } => {
                vals.len() * std::mem::size_of::<f32>() + valid_len(valid)
            }
            DecodedCol::F64 { vals, valid } => {
                vals.len() * std::mem::size_of::<f64>() + valid_len(valid)
            }
            DecodedCol::Bool { vals, valid } => vals.len() + valid_len(valid),
            DecodedCol::Bytes {
                data,
                offsets,
                valid,
                ..
            } => data.len() + offsets.len() * std::mem::size_of::<u32>() + valid_len(valid),
        }
    }

    fn len(&self) -> usize {
        match self {
            DecodedCol::I32 { vals, .. } => vals.len(),
            DecodedCol::I64 { vals, .. } => vals.len(),
            DecodedCol::F32 { vals, .. } => vals.len(),
            DecodedCol::F64 { vals, .. } => vals.len(),
            DecodedCol::Bool { vals, .. } => vals.len(),
            DecodedCol::Bytes { offsets, .. } => offsets.len().saturating_sub(1),
        }
    }

    fn format_cell(&self, row: usize) -> String {
        let is_valid = |valid: &Option<Vec<u8>>| valid.as_ref().is_none_or(|v| v[row] != 0);
        match self {
            DecodedCol::I32 { vals, valid, fmt } => {
                if !is_valid(valid) {
                    return String::new();
                }
                let v = vals[row];
                match fmt {
                    ColFormat::Date => format_date(v as i64),
                    ColFormat::TimeMillis => format_time_ms(v as i64),
                    ColFormat::Decimal { scale } => format_i128_decimal(v as i128, *scale),
                    ColFormat::Unsigned32 => (v as u32).to_string(),
                    _ => v.to_string(),
                }
            }
            DecodedCol::I64 { vals, valid, fmt } => {
                if !is_valid(valid) {
                    return String::new();
                }
                let v = vals[row];
                match fmt {
                    ColFormat::TimeMicros => format_time_ms(v.div_euclid(1000)),
                    ColFormat::TimeNanos => format_time_ms(v.div_euclid(1_000_000)),
                    ColFormat::TimestampMillis => format_timestamp_ms(v),
                    ColFormat::TimestampMicros => format_timestamp_ms(v.div_euclid(1000)),
                    ColFormat::TimestampNanos => format_timestamp_ms(v.div_euclid(1_000_000)),
                    ColFormat::Decimal { scale } => format_i128_decimal(v as i128, *scale),
                    ColFormat::Unsigned64 => (v as u64).to_string(),
                    _ => v.to_string(),
                }
            }
            DecodedCol::F32 { vals, valid } => {
                if !is_valid(valid) {
                    String::new()
                } else {
                    format_f64(vals[row] as f64)
                }
            }
            DecodedCol::F64 { vals, valid } => {
                if !is_valid(valid) {
                    String::new()
                } else {
                    format_f64(vals[row])
                }
            }
            DecodedCol::Bool { vals, valid } => {
                if !is_valid(valid) {
                    String::new()
                } else if vals[row] {
                    "true".to_string()
                } else {
                    "false".to_string()
                }
            }
            DecodedCol::Bytes {
                data,
                offsets,
                valid,
                fmt,
            } => {
                if !is_valid(valid) {
                    return String::new();
                }
                let start = offsets[row] as usize;
                let end = offsets[row + 1] as usize;
                let raw = &data[start..end];
                match fmt {
                    ColFormat::Decimal { scale } => format_decimal_bytes(raw, *scale),
                    _ => String::from_utf8_lossy(raw).into_owned(),
                }
            }
        }
    }
}

struct DecodedRowGroup {
    cols: Vec<DecodedCol>,
    bytes: usize,
}

/// Positional-read file wrapper so concurrent Rayon column decoders never race
/// on a shared OS file descriptor offset (as `File::try_clone` does on Unix).
struct PreadFile {
    file: Arc<File>,
    len: u64,
}

impl PreadFile {
    fn open(path: &Path) -> io::Result<Self> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        Ok(Self {
            file: Arc::new(file),
            len,
        })
    }
}

struct PreadSlice {
    file: Arc<File>,
    pos: u64,
    end: u64,
}

impl Read for PreadSlice {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let rem = self.end.saturating_sub(self.pos) as usize;
        let want = buf.len().min(rem);
        if want == 0 {
            return Ok(0);
        }
        #[cfg(unix)]
        let n = std::os::unix::fs::FileExt::read_at(&*self.file, &mut buf[..want], self.pos)?;
        #[cfg(windows)]
        let n = std::os::windows::fs::FileExt::seek_read(&*self.file, &mut buf[..want], self.pos)?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Length for PreadFile {
    fn len(&self) -> u64 {
        self.len
    }
}

impl ChunkReader for PreadFile {
    type T = PreadSlice;

    fn get_read(&self, start: u64) -> parquet::errors::Result<Self::T> {
        Ok(PreadSlice {
            file: Arc::clone(&self.file),
            pos: start.min(self.len),
            end: self.len,
        })
    }

    fn get_bytes(&self, start: u64, length: usize) -> parquet::errors::Result<Bytes> {
        let mut buf = vec![0u8; length];
        let mut slice = PreadSlice {
            file: Arc::clone(&self.file),
            pos: start.min(self.len),
            end: start.saturating_add(length as u64).min(self.len),
        };
        slice.read_exact(&mut buf)?;
        Ok(Bytes::from(buf))
    }
}

pub(crate) struct ParquetCache {
    reader: SerializedFileReader<PreadFile>,
    pub(crate) shape: TableShape,
    pub(crate) total_rows: usize,
    pub(crate) row_group_starts: Vec<usize>,
    row_group_counts: Vec<usize>,
    col_specs: Option<Vec<ColSpec>>,
    rg_cache: Mutex<LruCache<usize, Arc<DecodedRowGroup>>>,
    pub(crate) rg_cache_bytes: AtomicUsize,
    /// First `INITIAL_WINDOW` rows captured during `open_parquet` so `open()`
    /// doesn't re-decode row group 0.
    pub(crate) initial: Vec<TableRow>,
}

fn flat_col_specs(meta: &ParquetMetaData) -> Option<Vec<ColSpec>> {
    let schema = meta.file_metadata().schema();
    let fields = schema.get_fields();
    let schema_descr = meta.file_metadata().schema_descr();
    if fields.len() != schema_descr.num_columns() {
        return None;
    }
    let mut specs = Vec::with_capacity(fields.len());
    for (field, col_descr) in fields.iter().zip(schema_descr.columns()) {
        if !field.is_primitive() || col_descr.max_rep_level() != 0 || col_descr.max_def_level() > 1
        {
            return None;
        }
        let logical = col_descr.logical_type_ref();
        let converted = col_descr.converted_type();
        let fmt = match col_descr.physical_type() {
            PhysicalType::INT32 => match (logical, converted) {
                (Some(LogicalType::Date), _) | (_, ConvertedType::DATE) => ColFormat::Date,
                (
                    Some(LogicalType::Time(TimeType {
                        unit: TimeUnit::MILLIS,
                        ..
                    })),
                    _,
                )
                | (_, ConvertedType::TIME_MILLIS) => ColFormat::TimeMillis,
                (Some(LogicalType::Decimal(DecimalType { scale, .. })), _) => {
                    ColFormat::Decimal { scale: *scale }
                }
                (_, ConvertedType::DECIMAL) => ColFormat::Decimal {
                    scale: col_descr.type_scale(),
                },
                (
                    Some(LogicalType::Integer(IntType {
                        is_signed: false, ..
                    })),
                    _,
                )
                | (_, ConvertedType::UINT_8 | ConvertedType::UINT_16 | ConvertedType::UINT_32) => {
                    ColFormat::Unsigned32
                }
                _ => ColFormat::Plain,
            },
            PhysicalType::INT64 => match (logical, converted) {
                (
                    Some(LogicalType::Time(TimeType {
                        unit: TimeUnit::MICROS,
                        ..
                    })),
                    _,
                )
                | (_, ConvertedType::TIME_MICROS) => ColFormat::TimeMicros,
                (
                    Some(LogicalType::Time(TimeType {
                        unit: TimeUnit::NANOS,
                        ..
                    })),
                    _,
                ) => ColFormat::TimeNanos,
                (
                    Some(LogicalType::Timestamp(TimestampType {
                        unit: TimeUnit::MILLIS,
                        ..
                    })),
                    _,
                )
                | (_, ConvertedType::TIMESTAMP_MILLIS) => ColFormat::TimestampMillis,
                (
                    Some(LogicalType::Timestamp(TimestampType {
                        unit: TimeUnit::MICROS,
                        ..
                    })),
                    _,
                )
                | (_, ConvertedType::TIMESTAMP_MICROS) => ColFormat::TimestampMicros,
                (
                    Some(LogicalType::Timestamp(TimestampType {
                        unit: TimeUnit::NANOS,
                        ..
                    })),
                    _,
                ) => ColFormat::TimestampNanos,
                (Some(LogicalType::Decimal(DecimalType { scale, .. })), _) => {
                    ColFormat::Decimal { scale: *scale }
                }
                (_, ConvertedType::DECIMAL) => ColFormat::Decimal {
                    scale: col_descr.type_scale(),
                },
                (
                    Some(LogicalType::Integer(IntType {
                        is_signed: false, ..
                    })),
                    _,
                )
                | (_, ConvertedType::UINT_64) => ColFormat::Unsigned64,
                _ => ColFormat::Plain,
            },
            PhysicalType::FLOAT | PhysicalType::DOUBLE | PhysicalType::BOOLEAN => ColFormat::Plain,
            PhysicalType::BYTE_ARRAY => match (logical, converted) {
                (Some(LogicalType::Decimal(DecimalType { scale, .. })), _) => {
                    ColFormat::Decimal { scale: *scale }
                }
                (_, ConvertedType::DECIMAL) => ColFormat::Decimal {
                    scale: col_descr.type_scale(),
                },
                _ => ColFormat::Utf8OrBytes,
            },
            PhysicalType::INT96 | PhysicalType::FIXED_LEN_BYTE_ARRAY => return None,
        };
        specs.push(ColSpec {
            optional: col_descr.max_def_level() == 1,
            fmt,
        });
    }
    Some(specs)
}

/// Consecutive rows of a row group to read, and how many to pass over first.
#[derive(Clone, Copy)]
struct Run {
    skip: usize,
    take: usize,
}

/// The runs that read `rows` (ascending, each once).
fn runs_of(rows: &[usize]) -> Vec<Run> {
    let mut runs: Vec<Run> = Vec::new();
    let mut next = 0;
    for &row in rows {
        match runs.last_mut() {
            Some(run) if row == next => run.take += 1,
            _ => runs.push(Run {
                skip: row - next,
                take: 1,
            }),
        }
        next = row + 1;
    }
    runs
}

/// Read `runs`, handing `sink` each batch: its values, and for an optional
/// column a level per row (0: null, without a value). A file with fewer rows
/// than it says ends early.
fn read_runs<T: DataType>(
    mut reader: ColumnReaderImpl<T>,
    optional: bool,
    runs: &[Run],
    mut sink: impl FnMut(&[T::T], &[i16]) -> CmdResult<()>,
) -> CmdResult<()> {
    const BATCH: usize = 8192;
    let mut values = Vec::new();
    let mut levels = Vec::new();
    for run in runs {
        if run.skip > 0 {
            reader.skip_records(run.skip).map_err(io_err)?;
        }
        let mut left = run.take;
        while left > 0 {
            values.clear();
            levels.clear();
            let (records, _, _) = reader
                .read_records(
                    left.min(BATCH),
                    optional.then_some(&mut levels),
                    None,
                    &mut values,
                )
                .map_err(io_err)?;
            if records == 0 {
                return Ok(());
            }
            sink(&values, &levels)?;
            left -= records;
        }
    }
    Ok(())
}

/// A column's values (0 for a null) and, if it's optional, which aren't null.
type Values<T> = (Vec<T>, Option<Vec<u8>>);

fn read_values<T: DataType>(
    reader: ColumnReaderImpl<T>,
    optional: bool,
    runs: &[Run],
) -> CmdResult<Values<T::T>>
where
    T::T: Copy + Default,
{
    let rows = runs.iter().map(|r| r.take).sum();
    let mut vals = Vec::with_capacity(rows);
    let mut valid = optional.then(|| Vec::with_capacity(rows));
    read_runs(reader, optional, runs, |values, levels| {
        let Some(valid) = valid.as_mut() else {
            vals.extend_from_slice(values);
            return Ok(());
        };
        let mut vi = 0;
        for &level in levels {
            if level == 1 {
                vals.push(values[vi]);
                valid.push(1);
                vi += 1;
            } else {
                vals.push(T::T::default());
                valid.push(0);
            }
        }
        Ok(())
    })?;
    Ok((vals, valid))
}

fn read_bytes(
    reader: ColumnReaderImpl<ByteArrayType>,
    spec: ColSpec,
    runs: &[Run],
) -> CmdResult<DecodedCol> {
    let rows: usize = runs.iter().map(|r| r.take).sum();
    let mut data = Vec::with_capacity(rows.saturating_mul(12));
    let mut offsets = Vec::with_capacity(rows + 1);
    offsets.push(0u32);
    let mut valid = spec.optional.then(|| Vec::with_capacity(rows));
    read_runs(reader, spec.optional, runs, |values, levels| {
        let mut push = |value: &[u8]| {
            data.extend_from_slice(value);
            let end = u32::try_from(data.len())
                .map_err(|_| CmdError::Io("Parquet column exceeds 4 GiB".into()))?;
            offsets.push(end);
            Ok(())
        };
        let Some(valid) = valid.as_mut() else {
            return values.iter().try_for_each(|v| push(v.data()));
        };
        let mut vi = 0;
        for &level in levels {
            if level == 1 {
                push(values[vi].data())?;
                valid.push(1);
                vi += 1;
            } else {
                push(&[])?;
                valid.push(0);
            }
        }
        Ok(())
    })?;
    Ok(DecodedCol::Bytes {
        data,
        offsets,
        valid,
        fmt: spec.fmt,
    })
}

fn read_col(reader: ColumnReader, spec: ColSpec, runs: &[Run]) -> CmdResult<DecodedCol> {
    let ColSpec { optional, fmt } = spec;
    Ok(match reader {
        ColumnReader::Int32ColumnReader(cr) => {
            let (vals, valid) = read_values(cr, optional, runs)?;
            DecodedCol::I32 { vals, valid, fmt }
        }
        ColumnReader::Int64ColumnReader(cr) => {
            let (vals, valid) = read_values(cr, optional, runs)?;
            DecodedCol::I64 { vals, valid, fmt }
        }
        ColumnReader::FloatColumnReader(cr) => {
            let (vals, valid) = read_values(cr, optional, runs)?;
            DecodedCol::F32 { vals, valid }
        }
        ColumnReader::DoubleColumnReader(cr) => {
            let (vals, valid) = read_values(cr, optional, runs)?;
            DecodedCol::F64 { vals, valid }
        }
        ColumnReader::BoolColumnReader(cr) => {
            let (vals, valid) = read_values(cr, optional, runs)?;
            DecodedCol::Bool { vals, valid }
        }
        ColumnReader::ByteArrayColumnReader(cr) => read_bytes(cr, spec, runs)?,
        ColumnReader::Int96ColumnReader(_) | ColumnReader::FixedLenByteArrayColumnReader(_) => {
            return Err(CmdError::Io(
                "Unsupported column reader for fast path".into(),
            ));
        }
    })
}

fn decode_row_group_cols(
    reader: &SerializedFileReader<PreadFile>,
    rg_idx: usize,
    specs: &[ColSpec],
    runs: &[Run],
) -> CmdResult<DecodedRowGroup> {
    use rayon::prelude::*;
    let cols: Vec<DecodedCol> = specs
        .par_iter()
        .enumerate()
        .map(|(col_idx, &spec)| {
            let row_group = reader.get_row_group(rg_idx).map_err(io_err)?;
            let column = row_group.get_column_reader(col_idx).map_err(io_err)?;
            read_col(column, spec, runs)
        })
        .collect::<CmdResult<_>>()?;
    let bytes = cols
        .iter()
        .fold(0usize, |acc, c| acc.saturating_add(c.estimated_bytes()));
    Ok(DecodedRowGroup { cols, bytes })
}

fn format_decoded_row(cols: &[DecodedCol], row: usize) -> Vec<String> {
    let mut cells = Vec::with_capacity(cols.len());
    for col in cols {
        cells.push(col.format_cell(row));
    }
    cells
}

fn get_or_decode_rg(
    pq: &ParquetCache,
    rg_idx: usize,
    specs: &[ColSpec],
) -> CmdResult<Option<Arc<DecodedRowGroup>>> {
    {
        let mut cache = pq.rg_cache.lock();
        if let Some(hit) = cache.get(&rg_idx) {
            return Ok(Some(Arc::clone(hit)));
        }
    }
    let rg_meta = pq.reader.metadata().row_group(rg_idx);
    if rg_meta.total_byte_size() as usize > MAX_SINGLE_RG_BYTES {
        return Ok(None);
    }
    let rg_count = pq.row_group_counts[rg_idx];
    let decoded = Arc::new(decode_row_group_cols(
        &pq.reader,
        rg_idx,
        specs,
        &[Run {
            skip: 0,
            take: rg_count,
        }],
    )?);
    if decoded.bytes <= MAX_SINGLE_RG_BYTES {
        let mut cache = pq.rg_cache.lock();
        let bytes = decoded.bytes;
        cache.insert_with_budget(rg_idx, Arc::clone(&decoded), bytes);
        pq.rg_cache_bytes
            .store(cache.total_bytes(), Ordering::Relaxed);
    }
    Ok(Some(decoded))
}

pub(crate) fn open_parquet(path: &Path) -> CmdResult<ParquetCache> {
    let file = PreadFile::open(path).map_err(io_err)?;
    let reader = SerializedFileReader::new(file).map_err(io_err)?;
    let meta = reader.metadata();
    let schema = meta.file_metadata().schema();
    let headers: Vec<String> = schema
        .get_fields()
        .iter()
        .map(|f| f.name().to_string())
        .collect();
    let total_rows = meta.file_metadata().num_rows().max(0) as usize;
    let col_specs = flat_col_specs(meta);

    let mut row_group_starts = Vec::with_capacity(meta.num_row_groups());
    let mut row_group_counts = Vec::with_capacity(meta.num_row_groups());
    let mut acc = 0usize;
    for rg in meta.row_groups() {
        let count = rg.num_rows().max(0) as usize;
        row_group_starts.push(acc);
        row_group_counts.push(count);
        acc += count;
    }

    let mut sample: Vec<Vec<String>> = Vec::with_capacity(SAMPLE_ROWS.min(total_rows));
    for rg_idx in 0..meta.num_row_groups() {
        if sample.len() >= SAMPLE_ROWS {
            break;
        }
        let want = SAMPLE_ROWS - sample.len();
        if let Some(specs) = col_specs.as_deref() {
            let run = Run {
                skip: 0,
                take: want,
            };
            let cols = decode_row_group_cols(&reader, rg_idx, specs, &[run])?.cols;
            let avail = cols.first().map_or(0, DecodedCol::len);
            for local in 0..avail.min(want) {
                sample.push(format_decoded_row(&cols, local));
            }
            continue;
        }
        let rg_reader = reader.get_row_group(rg_idx).map_err(io_err)?;
        let iter = rg_reader.get_row_iter(None).map_err(io_err)?;
        for row_res in iter {
            let row = row_res.map_err(io_err)?;
            sample.push(row_to_cells(&row, headers.len()));
            if sample.len() >= SAMPLE_ROWS {
                break;
            }
        }
    }

    let shape = TableShape::of(headers, &sample);
    let initial = sample
        .into_iter()
        .take(INITIAL_WINDOW)
        .enumerate()
        .map(|(i, cells)| TableRow {
            index: i + 1,
            cells,
        })
        .collect();

    Ok(ParquetCache {
        reader,
        shape,
        total_rows,
        row_group_starts,
        row_group_counts,
        col_specs,
        rg_cache: Mutex::new(LruCache::new(256, MAX_RG_CACHE_BYTES)),
        rg_cache_bytes: AtomicUsize::new(0),
        initial,
    })
}

pub(crate) fn read_parquet_unsorted(
    pq: &ParquetCache,
    offset: usize,
    limit: usize,
) -> CmdResult<Vec<TableRow>> {
    if limit == 0 || offset >= pq.total_rows {
        return Ok(Vec::new());
    }
    let end = offset.saturating_add(limit).min(pq.total_rows);
    let mut out = Vec::with_capacity(end - offset);

    for (rg_idx, (&rg_start, &rg_count)) in pq
        .row_group_starts
        .iter()
        .zip(&pq.row_group_counts)
        .enumerate()
    {
        let rg_end = rg_start + rg_count;
        if rg_end <= offset {
            continue;
        }
        if rg_start >= end {
            break;
        }
        let skip = offset.saturating_sub(rg_start);
        let take = (rg_end.min(end)) - (rg_start + skip);
        if let Some(specs) = pq.col_specs.as_deref() {
            if let Some(cached) = get_or_decode_rg(pq, rg_idx, specs)? {
                let avail = cached.cols.first().map_or(0, DecodedCol::len);
                for local in skip..(skip + take).min(avail) {
                    out.push(TableRow {
                        index: rg_start + local + 1,
                        cells: format_decoded_row(&cached.cols, local),
                    });
                }
                continue;
            }
            let decoded = decode_row_group_cols(&pq.reader, rg_idx, specs, &[Run { skip, take }])?;
            let got = decoded.cols.first().map_or(take, DecodedCol::len).min(take);
            for local in 0..got {
                out.push(TableRow {
                    index: rg_start + skip + local + 1,
                    cells: format_decoded_row(&decoded.cols, local),
                });
            }
            continue;
        }
        let rg_reader = pq.reader.get_row_group(rg_idx).map_err(io_err)?;
        let iter = rg_reader.get_row_iter(None).map_err(io_err)?;
        for (i, row_res) in iter.skip(skip).take(take).enumerate() {
            let row = row_res.map_err(io_err)?;
            out.push(TableRow {
                index: rg_start + skip + i + 1,
                cells: row_to_cells(&row, pq.shape.headers.len()),
            });
        }
    }
    Ok(out)
}

/// Fast path for top-level non-repeated primitive Parquet columns: reads typed
/// batches directly via `ColumnReader` without allocating `Row`/`Field`/`String`.
fn try_compute_parquet_sort_typed(
    pq: &ParquetCache,
    col: usize,
    descending: bool,
) -> CmdResult<Option<crate::stats::ComputedSort>> {
    let meta = pq.reader.metadata();
    if meta.num_row_groups() == 0 {
        return Ok(Some(crate::stats::ComputedSort::identity(0)));
    }
    let schema = meta.file_metadata().schema();
    let Some(field) = schema.get_fields().get(col) else {
        return Ok(Some(crate::stats::ComputedSort::identity(pq.total_rows)));
    };
    if !field.is_primitive() {
        return Ok(None);
    }
    // Map top-level field index to leaf column index only when all prior fields
    // are single primitive columns (no nested/repeated structs before `col`).
    if !schema.get_fields()[..col].iter().all(|f| f.is_primitive()) {
        return Ok(None);
    }
    let schema_descr = meta.file_metadata().schema_descr();
    let Some(col_descr) = schema_descr.columns().get(col) else {
        return Ok(None);
    };
    if col_descr.max_rep_level() != 0 || col_descr.max_def_level() > 1 {
        return Ok(None);
    }
    let logical = col_descr.logical_type_ref();
    let converted = col_descr.converted_type();
    let is_utf8 = matches!(
        (logical, converted),
        (Some(LogicalType::String), _) | (_, ConvertedType::UTF8)
    );
    let is_temporal_int = matches!(
        (logical, converted),
        (
            Some(LogicalType::Date | LogicalType::Time { .. } | LogicalType::Timestamp { .. }),
            _,
        ) | (
            _,
            ConvertedType::DATE
                | ConvertedType::TIME_MILLIS
                | ConvertedType::TIME_MICROS
                | ConvertedType::TIMESTAMP_MILLIS
                | ConvertedType::TIMESTAMP_MICROS,
        )
    );
    let is_plain_numeric_or_bool = matches!(
        (logical, converted),
        (None, ConvertedType::NONE)
            | (Some(LogicalType::Integer { .. }), _)
            | (
                None,
                ConvertedType::INT_8
                    | ConvertedType::INT_16
                    | ConvertedType::INT_32
                    | ConvertedType::INT_64
                    | ConvertedType::UINT_8
                    | ConvertedType::UINT_16
                    | ConvertedType::UINT_32
                    | ConvertedType::UINT_64,
            )
    );
    if !is_plain_numeric_or_bool && !is_temporal_int && !is_utf8 {
        return Ok(None);
    }
    let is_unsigned = matches!(
        logical,
        Some(LogicalType::Integer(IntType {
            is_signed: false,
            ..
        }))
    ) || matches!(
        converted,
        ConvertedType::UINT_8
            | ConvertedType::UINT_16
            | ConvertedType::UINT_32
            | ConvertedType::UINT_64
    );
    let optional = col_descr.max_def_level() == 1;
    let phys_type = col_descr.physical_type();

    const BATCH: usize = 8192;

    macro_rules! read_typed {
        ($variant:ident, $decoded:ident, $raw:ty, $out:ty, $conv:expr, $cmp:expr) => {{
            use rayon::prelude::*;
            let num_rgs = meta.num_row_groups();
            let decode_rg = |rg_idx: usize| -> CmdResult<Option<(Vec<($out, usize)>, Vec<usize>)>> {
                let cached_rg = pq.rg_cache.lock().get(&rg_idx).map(Arc::clone);
                if let Some(decoded) = cached_rg
                    && let Some(DecodedCol::$decoded { vals, valid, .. }) = decoded.cols.get(col)
                {
                    let base = pq.row_group_starts[rg_idx];
                    let mut non_null: Vec<($out, usize)> = Vec::with_capacity(vals.len());
                    let mut nulls: Vec<usize> = Vec::new();
                    if let Some(valid) = valid {
                        for (i, (&v, &ok)) in vals.iter().zip(valid.iter()).enumerate() {
                            if ok != 0 {
                                non_null.push((($conv)(v), base + i));
                            } else {
                                nulls.push(base + i);
                            }
                        }
                    } else {
                        for (i, &v) in vals.iter().enumerate() {
                            non_null.push((($conv)(v), base + i));
                        }
                    }
                    return Ok(Some((non_null, nulls)));
                }
                let rg = pq.reader.get_row_group(rg_idx).map_err(io_err)?;
                let ColumnReader::$variant(mut cr) = rg.get_column_reader(col).map_err(io_err)?
                else {
                    return Ok(None);
                };
                let rg_rows = meta.row_group(rg_idx).num_rows().max(0) as usize;
                let mut non_null: Vec<($out, usize)> = Vec::with_capacity(rg_rows);
                let mut nulls: Vec<usize> = Vec::new();
                let mut row_idx = pq.row_group_starts[rg_idx];
                let mut val_buf: Vec<$raw> = Vec::with_capacity(BATCH);
                let mut def_buf: Vec<i16> = Vec::with_capacity(if optional { BATCH } else { 0 });
                loop {
                    val_buf.clear();
                    def_buf.clear();
                    let (records, _values_read, _levels_read) = cr
                        .read_records(
                            BATCH,
                            if optional { Some(&mut def_buf) } else { None },
                            None,
                            &mut val_buf,
                        )
                        .map_err(io_err)?;
                    if records == 0 {
                        break;
                    }
                    if optional {
                        let mut vi = 0;
                        for &d in &def_buf {
                            if d == 1 {
                                non_null.push((($conv)(val_buf[vi]), row_idx));
                                vi += 1;
                            } else {
                                nulls.push(row_idx);
                            }
                            row_idx += 1;
                        }
                    } else {
                        for &v in &val_buf {
                            non_null.push((($conv)(v), row_idx));
                            row_idx += 1;
                        }
                    }
                }
                Ok(Some((non_null, nulls)))
            };
            let parts: Vec<Option<(Vec<($out, usize)>, Vec<usize>)>> = if num_rgs > 1 {
                (0..num_rgs)
                    .into_par_iter()
                    .map(decode_rg)
                    .collect::<CmdResult<Vec<_>>>()?
            } else {
                (0..num_rgs).map(decode_rg).collect::<CmdResult<Vec<_>>>()?
            };
            let (mut non_null, nulls) = if parts.len() == 1 {
                match parts.into_iter().next().unwrap() {
                    Some(pair) => pair,
                    None => return Ok(None),
                }
            } else {
                let mut non_null = Vec::with_capacity(pq.total_rows);
                let mut nulls = Vec::new();
                for part in parts {
                    let Some((nn, nl)) = part else {
                        return Ok(None);
                    };
                    non_null.extend(nn);
                    nulls.extend(nl);
                }
                (non_null, nulls)
            };
            {
                if non_null.len() >= 16_384 {
                    if descending {
                        non_null.par_sort_unstable_by(|a, b| {
                            $cmp(&b.0, &a.0).then_with(|| a.1.cmp(&b.1))
                        });
                    } else {
                        non_null.par_sort_unstable_by(|a, b| {
                            $cmp(&a.0, &b.0).then_with(|| a.1.cmp(&b.1))
                        });
                    }
                } else if descending {
                    non_null.sort_unstable_by(|a, b| $cmp(&b.0, &a.0).then_with(|| a.1.cmp(&b.1)));
                } else {
                    non_null.sort_unstable_by(|a, b| $cmp(&a.0, &b.0).then_with(|| a.1.cmp(&b.1)));
                }
            }
            let non_null_len = non_null.len();
            let tie_runs = crate::stats::collect_tie_runs(non_null_len, |i, j| {
                $cmp(&non_null[i].0, &non_null[j].0).is_eq()
            });
            let mut order = Vec::with_capacity(non_null_len + nulls.len());
            order.extend(non_null.into_iter().map(|(_, i)| i));
            order.extend(nulls);
            Ok(Some(crate::stats::ComputedSort {
                order,
                non_null: non_null_len,
                tie_runs,
            }))
        }};
    }

    match phys_type {
        parquet::basic::Type::INT32 if is_unsigned => {
            read_typed!(
                Int32ColumnReader,
                I32,
                i32,
                u64,
                |v: i32| v as u32 as u64,
                Ord::cmp
            )
        }
        parquet::basic::Type::INT32 => {
            read_typed!(
                Int32ColumnReader,
                I32,
                i32,
                i64,
                |v: i32| v as i64,
                Ord::cmp
            )
        }
        parquet::basic::Type::INT64 if is_unsigned => {
            read_typed!(
                Int64ColumnReader,
                I64,
                i64,
                u64,
                |v: i64| v as u64,
                Ord::cmp
            )
        }
        parquet::basic::Type::INT64 => {
            read_typed!(Int64ColumnReader, I64, i64, i64, |v: i64| v, Ord::cmp)
        }
        parquet::basic::Type::FLOAT => {
            read_typed!(
                FloatColumnReader,
                F32,
                f32,
                f64,
                |v: f32| v as f64,
                f64::total_cmp
            )
        }
        parquet::basic::Type::DOUBLE => {
            read_typed!(
                DoubleColumnReader,
                F64,
                f64,
                f64,
                |v: f64| v,
                f64::total_cmp
            )
        }
        parquet::basic::Type::BOOLEAN => {
            read_typed!(BoolColumnReader, Bool, bool, bool, |v: bool| v, Ord::cmp)
        }
        parquet::basic::Type::BYTE_ARRAY if is_utf8 => {
            use rayon::prelude::*;
            type Utf8Chunk = (Vec<u8>, Vec<Option<(usize, usize)>>);
            // Read UTF-8 values in parallel across row groups into lowercased byte
            // buffers + (start, end) spans, avoiding per-row `Row`/`Field`/`String` allocs.
            let num_rgs = meta.num_row_groups();
            let decode_rg = |rg_idx: usize| -> CmdResult<Option<Utf8Chunk>> {
                let rg = pq.reader.get_row_group(rg_idx).map_err(io_err)?;
                let ColumnReader::ByteArrayColumnReader(mut cr) =
                    rg.get_column_reader(col).map_err(io_err)?
                else {
                    return Ok(None);
                };
                let rg_rows = meta.row_group(rg_idx).num_rows().max(0) as usize;
                let mut buf: Vec<u8> = Vec::with_capacity(rg_rows.saturating_mul(16));
                let mut spans: Vec<Option<(usize, usize)>> = Vec::with_capacity(rg_rows);
                let mut val_buf: Vec<parquet::data_type::ByteArray> = Vec::with_capacity(BATCH);
                let mut def_buf: Vec<i16> = Vec::with_capacity(if optional { BATCH } else { 0 });
                loop {
                    val_buf.clear();
                    def_buf.clear();
                    let (records, _values_read, _levels_read) = cr
                        .read_records(
                            BATCH,
                            if optional { Some(&mut def_buf) } else { None },
                            None,
                            &mut val_buf,
                        )
                        .map_err(io_err)?;
                    if records == 0 {
                        break;
                    }
                    let mut push_bytes = |raw: &[u8]| -> (usize, usize) {
                        let start = buf.len();
                        if raw.is_ascii() {
                            buf.extend(raw.iter().map(u8::to_ascii_lowercase));
                        } else if let Ok(s) = std::str::from_utf8(raw) {
                            let mut tmp = [0u8; 4];
                            for c in s.chars() {
                                for lc in c.to_lowercase() {
                                    buf.extend_from_slice(lc.encode_utf8(&mut tmp).as_bytes());
                                }
                            }
                        } else {
                            buf.extend_from_slice(raw);
                        }
                        (start, buf.len())
                    };
                    if optional {
                        let mut vi = 0;
                        for &d in &def_buf {
                            if d == 1 {
                                spans.push(Some(push_bytes(val_buf[vi].data())));
                                vi += 1;
                            } else {
                                spans.push(None);
                            }
                        }
                    } else {
                        for v in &val_buf {
                            spans.push(Some(push_bytes(v.data())));
                        }
                    }
                }
                Ok(Some((buf, spans)))
            };
            let parts: Vec<Option<Utf8Chunk>> = if num_rgs > 1 {
                (0..num_rgs)
                    .into_par_iter()
                    .map(decode_rg)
                    .collect::<CmdResult<Vec<_>>>()?
            } else {
                (0..num_rgs).map(decode_rg).collect::<CmdResult<Vec<_>>>()?
            };
            let (buf, spans) = if parts.len() == 1 {
                match parts.into_iter().next().unwrap() {
                    Some(pair) => pair,
                    None => return Ok(None),
                }
            } else {
                let total_bytes: usize = parts
                    .iter()
                    .filter_map(|p| p.as_ref().map(|(b, _)| b.len()))
                    .sum();
                let mut buf = Vec::with_capacity(total_bytes);
                let mut spans = Vec::with_capacity(pq.total_rows);
                for part in parts {
                    let Some((b, s)) = part else {
                        return Ok(None);
                    };
                    let base = buf.len();
                    buf.extend_from_slice(&b);
                    spans.extend(
                        s.into_iter()
                            .map(|opt| opt.map(|(st, en)| (base + st, base + en))),
                    );
                }
                (buf, spans)
            };
            let mut order: Vec<usize> = (0..spans.len()).collect();
            let cmp_fn = |&a: &usize, &b: &usize| match (spans[a], spans[b]) {
                (None, None) => a.cmp(&b),
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                (Some((sa, ea)), Some((sb, eb))) => {
                    let ord = buf[sa..ea].cmp(&buf[sb..eb]);
                    let ord = if descending { ord.reverse() } else { ord };
                    ord.then_with(|| a.cmp(&b))
                }
            };
            if order.len() >= 16_384 {
                use rayon::prelude::*;
                order.par_sort_unstable_by(cmp_fn);
            } else {
                order.sort_unstable_by(cmp_fn);
            }
            let non_null_len = order
                .iter()
                .position(|&idx| spans[idx].is_none())
                .unwrap_or(order.len());
            let tie_runs = crate::stats::collect_tie_runs(non_null_len, |i, j| {
                let (sa, ea) = spans[order[i]].unwrap();
                let (sb, eb) = spans[order[j]].unwrap();
                buf[sa..ea] == buf[sb..eb]
            });
            Ok(Some(crate::stats::ComputedSort {
                order,
                non_null: non_null_len,
                tie_runs,
            }))
        }
        _ => Ok(None),
    }
}

pub(crate) fn compute_parquet_sort(
    pq: &ParquetCache,
    col: usize,
    descending: bool,
) -> CmdResult<crate::stats::ComputedSort> {
    if let Some(order) = try_compute_parquet_sort_typed(pq, col, descending)? {
        return Ok(order);
    }
    let meta = pq.reader.metadata();
    let schema = meta.file_metadata().schema();
    let Some(field) = schema.get_fields().get(col).cloned() else {
        return Ok(crate::stats::ComputedSort::identity(pq.total_rows));
    };
    let projection = Type::group_type_builder(schema.name())
        .with_fields(vec![field])
        .build()
        .map_err(io_err)?;

    let mut values = Vec::with_capacity(pq.total_rows);
    for rg_idx in 0..meta.num_row_groups() {
        let rg_reader = pq.reader.get_row_group(rg_idx).map_err(io_err)?;
        let iter = rg_reader
            .get_row_iter(Some(projection.clone()))
            .map_err(io_err)?;
        for row_res in iter {
            let row = row_res.map_err(io_err)?;
            let cell = row
                .get_column_iter()
                .next()
                .map(|(_, f)| format_field(f))
                .unwrap_or_default();
            values.push(cell);
        }
    }
    Ok(crate::stats::sort_indices_full(&values, descending))
}

/// Add the row `cells` to `batch` for each of `wants` (sorted by row) that
/// asks for the same row as `wants[at]`; returns where the next row's start.
fn push_wanted(
    batch: &mut Vec<(usize, TableRow)>,
    wants: &[(usize, usize)],
    at: usize,
    rg_start: usize,
    cells: Vec<String>,
) -> usize {
    let row = wants[at].0;
    let same = wants[at..].iter().take_while(|w| w.0 == row).count();
    let index = rg_start + row + 1;
    batch.extend(
        std::iter::repeat_n(cells, same)
            .zip(&wants[at..at + same])
            .map(|(cells, &(_, out_pos))| (out_pos, TableRow { index, cells })),
    );
    at + same
}

pub(crate) fn read_parquet_indices(
    pq: &ParquetCache,
    indices: &[usize],
) -> CmdResult<Vec<TableRow>> {
    if indices.is_empty() {
        return Ok(Vec::new());
    }
    // Group requested row indices by row group so each needed row group is decoded once.
    let mut by_rg: HashMap<usize, Vec<(usize, usize)>> = HashMap::new();
    for (out_pos, &row_idx) in indices.iter().enumerate() {
        let rg_idx = match pq.row_group_starts.binary_search(&row_idx) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        };
        let local_idx = row_idx - pq.row_group_starts[rg_idx];
        by_rg.entry(rg_idx).or_default().push((local_idx, out_pos));
    }

    let decode_one =
        |(rg_idx, mut wants): (usize, Vec<(usize, usize)>)| -> CmdResult<Vec<(usize, TableRow)>> {
            wants.sort_unstable_by_key(|&(local, _)| local);
            let rg_start = pq.row_group_starts[rg_idx];
            let mut batch: Vec<(usize, TableRow)> = Vec::with_capacity(wants.len());
            if let Some(specs) = pq.col_specs.as_deref() {
                if let Some(decoded) = get_or_decode_rg(pq, rg_idx, specs)? {
                    let avail = decoded.cols.first().map_or(0, DecodedCol::len);
                    let mut w_pos = 0usize;
                    while w_pos < wants.len() {
                        let target = wants[w_pos].0;
                        if target >= avail {
                            break;
                        }
                        let cells = format_decoded_row(&decoded.cols, target);
                        w_pos = push_wanted(&mut batch, &wants, w_pos, rg_start, cells);
                    }
                    return Ok(batch);
                }
                // Large row group (>16 MiB): skip/read only the requested sorted indices
                // via ColumnReader instead of allocating full `Row`/`Field` objects.
                let mut unique_targets = Vec::with_capacity(wants.len());
                for &(local, _) in &wants {
                    if unique_targets.last() != Some(&local) {
                        unique_targets.push(local);
                    }
                }
                let decoded =
                    decode_row_group_cols(&pq.reader, rg_idx, specs, &runs_of(&unique_targets))?;
                let avail = decoded.cols.first().map_or(0, DecodedCol::len);
                let mut w_pos = 0usize;
                for u_idx in 0..unique_targets.len().min(avail) {
                    let cells = format_decoded_row(&decoded.cols, u_idx);
                    w_pos = push_wanted(&mut batch, &wants, w_pos, rg_start, cells);
                }
                return Ok(batch);
            }
            let rg_reader = pq.reader.get_row_group(rg_idx).map_err(io_err)?;
            let mut iter = rg_reader.get_row_iter(None).map_err(io_err)?;
            let mut cur = 0usize;
            let mut w_pos = 0usize;
            while w_pos < wants.len() {
                let target = wants[w_pos].0;
                let skip = target - cur;
                let Some(row_res) = iter.nth(skip) else {
                    break;
                };
                let row = row_res.map_err(io_err)?;
                let cells = row_to_cells(&row, pq.shape.headers.len());
                cur = target + 1;
                w_pos = push_wanted(&mut batch, &wants, w_pos, rg_start, cells);
            }
            Ok(batch)
        };

    let batches: Vec<Vec<(usize, TableRow)>> = if by_rg.len() > 1 {
        use rayon::prelude::*;
        let items: Vec<_> = by_rg.into_iter().collect();
        items
            .into_par_iter()
            .map(decode_one)
            .collect::<CmdResult<Vec<_>>>()?
    } else {
        by_rg
            .into_iter()
            .map(decode_one)
            .collect::<CmdResult<Vec<_>>>()?
    };

    let mut out: Vec<Option<TableRow>> = vec![None; indices.len()];
    for batch in batches {
        for (pos, row) in batch {
            out[pos] = Some(row);
        }
    }

    Ok(out.into_iter().flatten().collect())
}

fn row_to_cells(row: &Row, col_count: usize) -> Vec<String> {
    let mut cells = Vec::with_capacity(col_count);
    for (_, field) in row.get_column_iter() {
        cells.push(format_field(field));
    }
    cells
}

fn format_field(field: &Field) -> String {
    match field {
        Field::Null => String::new(),
        Field::Bool(b) => b.to_string(),
        Field::Byte(v) => v.to_string(),
        Field::Short(v) => v.to_string(),
        Field::Int(v) => v.to_string(),
        Field::Long(v) => v.to_string(),
        Field::UByte(v) => v.to_string(),
        Field::UShort(v) => v.to_string(),
        Field::UInt(v) => v.to_string(),
        Field::ULong(v) => v.to_string(),
        Field::Float16(v) => format_f64(f32::from(*v) as f64),
        Field::Float(v) => format_f64(*v as f64),
        Field::Double(v) => format_f64(*v),
        Field::Decimal(d) => format_decimal(d),
        Field::Str(s) => s.clone(),
        Field::Bytes(b) => String::from_utf8_lossy(b.data()).into_owned(),
        Field::Date(days) => format_date(*days as i64),
        Field::TimestampMillis(ms) => format_timestamp_ms(*ms),
        Field::TimestampMicros(us) => format_timestamp_ms(us.div_euclid(1000)),
        Field::TimeMillis(ms) => format_time_ms(*ms as i64),
        Field::TimeMicros(us) => format_time_ms(us.div_euclid(1000)),
        Field::ListInternal(list) => {
            let items: Vec<serde_json::Value> = list.elements().iter().map(field_to_json).collect();
            serde_json::to_string(&items).unwrap_or_default()
        }
        Field::MapInternal(map) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in map.entries() {
                obj.insert(format_field(k), field_to_json(v));
            }
            serde_json::to_string(&obj).unwrap_or_default()
        }
        Field::Group(row) => {
            let mut obj = serde_json::Map::new();
            for (name, f) in row.get_column_iter() {
                obj.insert(name.clone(), field_to_json(f));
            }
            serde_json::to_string(&obj).unwrap_or_default()
        }
    }
}

fn field_to_json(field: &Field) -> serde_json::Value {
    match field {
        Field::Null => serde_json::Value::Null,
        Field::Bool(b) => serde_json::Value::Bool(*b),
        Field::Byte(v) => (*v).into(),
        Field::Short(v) => (*v).into(),
        Field::Int(v) => (*v).into(),
        Field::Long(v) => (*v).into(),
        Field::UByte(v) => (*v).into(),
        Field::UShort(v) => (*v).into(),
        Field::UInt(v) => (*v).into(),
        Field::ULong(v) => (*v).into(),
        Field::Float16(v) => serde_json::Number::from_f64(f32::from(*v) as f64)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        Field::Float(v) => serde_json::Number::from_f64(*v as f64)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        Field::Double(v) => serde_json::Number::from_f64(*v)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        Field::ListInternal(list) => {
            serde_json::Value::Array(list.elements().iter().map(field_to_json).collect())
        }
        Field::MapInternal(map) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in map.entries() {
                obj.insert(format_field(k), field_to_json(v));
            }
            serde_json::Value::Object(obj)
        }
        Field::Group(row) => {
            let mut obj = serde_json::Map::new();
            for (name, f) in row.get_column_iter() {
                obj.insert(name.clone(), field_to_json(f));
            }
            serde_json::Value::Object(obj)
        }
        other => serde_json::Value::String(format_field(other)),
    }
}

fn format_decimal(d: &Decimal) -> String {
    format_decimal_bytes(d.data(), d.scale())
}

fn format_decimal_bytes(bytes: &[u8], raw_scale: i32) -> String {
    if bytes.is_empty() {
        return "0".to_string();
    }
    // Sign-extend big-endian two's complement into i128 (covers up to 38 decimal digits).
    let neg = bytes[0] & 0x80 != 0;
    let mut buf = [if neg { 0xffu8 } else { 0u8 }; 16];
    let take = bytes.len().min(16);
    buf[16 - take..].copy_from_slice(&bytes[bytes.len() - take..]);
    format_i128_decimal(i128::from_be_bytes(buf), raw_scale)
}

fn format_i128_decimal(val: i128, raw_scale: i32) -> String {
    let scale = raw_scale.max(0) as usize;
    let abs = val.unsigned_abs().to_string();
    let sign = if val < 0 { "-" } else { "" };
    if scale == 0 {
        return format!("{sign}{abs}");
    }
    if abs.len() <= scale {
        let zeros = "0".repeat(scale - abs.len());
        format!("{sign}0.{zeros}{abs}")
    } else {
        let split = abs.len() - scale;
        format!("{sign}{}.{}", &abs[..split], &abs[split..])
    }
}

fn format_f64(v: f64) -> String {
    if v == 0.0 {
        return "0".to_string();
    }
    v.to_string()
}

/// Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

fn format_date(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    if y < 0 {
        format!("-{:04}-{m:02}-{d:02}", -y)
    } else {
        format!("{y:04}-{m:02}-{d:02}")
    }
}

fn format_timestamp_ms(ms: i64) -> String {
    let day_ms = 86_400_000i64;
    let days = ms.div_euclid(day_ms);
    let rem = ms.rem_euclid(day_ms);
    let date = format_date(days);
    if rem == 0 {
        return date;
    }
    let h = rem / 3_600_000;
    let m = (rem % 3_600_000) / 60_000;
    let s = (rem % 60_000) / 1000;
    let milli = rem % 1000;
    format!("{date}T{h:02}:{m:02}:{s:02}.{milli:03}Z")
}

fn format_time_ms(ms: i64) -> String {
    let rem = ms.rem_euclid(86_400_000);
    let h = rem / 3_600_000;
    let m = (rem % 3_600_000) / 60_000;
    let s = (rem % 60_000) / 1000;
    let milli = rem % 1000;
    if milli == 0 {
        format!("{h:02}:{m:02}:{s:02}")
    } else {
        format!("{h:02}:{m:02}:{s:02}.{milli:03}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Tables;
    use parquet::data_type::{ByteArray, Int64Type};
    use parquet::file::properties::WriterProperties;
    use parquet::file::writer::SerializedFileWriter;
    use parquet::schema::parser::parse_message_type;

    const ROWS: usize = 40_000;

    /// `id` counts down, `name` is null in every third row; pages, batches and
    /// row groups all end in different places.
    fn write(path: &Path) {
        let schema = "message t { required int64 id; optional binary name (UTF8); }";
        let schema = Arc::new(parse_message_type(schema).unwrap());
        let props = WriterProperties::builder()
            .set_data_page_row_count_limit(5_000)
            .set_write_batch_size(1_000)
            .build();
        let file = std::fs::File::create(path).unwrap();
        let mut out = SerializedFileWriter::new(file, schema, Arc::new(props)).unwrap();
        for rows in [0..30_000, 30_000..ROWS] {
            let ids: Vec<i64> = rows.clone().map(|r| (ROWS - 1 - r) as i64).collect();
            let levels: Vec<i16> = rows.clone().map(|r| i16::from(r % 3 != 0)).collect();
            let names: Vec<ByteArray> = rows
                .filter(|r| r % 3 != 0)
                .map(|r| ByteArray::from(format!("n{r}").as_str()))
                .collect();
            let mut group = out.next_row_group().unwrap();
            let mut col = group.next_column().unwrap().unwrap();
            col.typed::<Int64Type>()
                .write_batch(&ids, None, None)
                .unwrap();
            col.close().unwrap();
            let mut col = group.next_column().unwrap().unwrap();
            col.typed::<ByteArrayType>()
                .write_batch(&names, Some(&levels), None)
                .unwrap();
            col.close().unwrap();
            group.close().unwrap();
        }
        out.close().unwrap();
    }

    fn row(r: usize) -> Vec<String> {
        let name = if r.is_multiple_of(3) {
            String::new()
        } else {
            format!("n{r}")
        };
        vec![(ROWS - 1 - r).to_string(), name]
    }

    #[test]
    fn windows_match_the_rows_written() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.parquet");
        write(&path);
        let cells = |start, sort: Option<usize>, desc| -> Vec<Vec<String>> {
            let tables = Tables::default();
            let window = tables.window(&path, start, 300, sort, desc).unwrap();
            window.rows.into_iter().map(|r| r.cells).collect()
        };
        for start in [0, 4_900, 8_100, 29_900, 39_700] {
            let want: Vec<_> = (start..start + 300).map(row).collect();
            assert_eq!(cells(start, None, false), want, "from {start}");
            let want: Vec<_> = (start..start + 300).map(|r| row(ROWS - 1 - r)).collect();
            assert_eq!(cells(start, Some(0), false), want, "sorted from {start}");
        }
    }

    #[test]
    fn scattered_rows_are_read_in_runs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.parquet");
        write(&path);
        let pq = open_parquet(&path).unwrap();
        let specs = pq.col_specs.as_deref().unwrap();
        let rows: Vec<usize> = [0, 3, 4, 5_001]
            .into_iter()
            .chain(8_000..20_000)
            .chain([29_998, 29_999])
            .collect();
        let runs = runs_of(&rows);
        assert_eq!(runs.len(), 5);
        let group = decode_row_group_cols(&pq.reader, 0, specs, &runs).unwrap();
        for (at, &r) in rows.iter().enumerate() {
            assert_eq!(format_decoded_row(&group.cols, at), row(r), "row {r}");
        }
    }
}
