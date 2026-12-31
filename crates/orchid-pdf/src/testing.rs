//! Small PDFs for tests.

/// A minimal two-page PDF with one line of Helvetica text on each.
pub fn two_page_pdf() -> Vec<u8> {
    pdf_with("", "", &[])
}

/// `two_page_pdf` with `catalog` added to its catalog, `page1` to its
/// first page, and `extra` objects after its own seven (numbered from 8).
pub fn pdf_with(catalog: &str, page1: &str, extra: &[&str]) -> Vec<u8> {
    let page = |text: &str| format!("BT /F1 24 Tf 72 700 Td ({text}) Tj ET");
    let streams = [page("Sigma algebras"), page("Lebesgue integral")];
    let mut objects = vec![
        format!("<< /Type /Catalog /Pages 2 0 R{catalog} >>"),
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_string(),
        format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >>{page1} >>"),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>".to_string(),
    ];
    for s in &streams {
        objects.push(format!("<< /Length {} >>\nstream\n{s}\nendstream", s.len()));
    }
    objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string());
    objects.extend(extra.iter().map(|o| o.to_string()));
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (i, o) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{o}\nendobj\n", i + 1).bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
    for o in offsets {
        out.extend(format!("{o:010} 00000 n \n").bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .bytes(),
    );
    out
}
