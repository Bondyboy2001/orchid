//! Freehand highlight stroke widening & polygon union compiled to WebAssembly.

use std::cell::RefCell;

use i_overlay::mesh::float::stroke::offset::StrokeOffset;
use i_overlay::mesh::float::style::{LineCap, LineJoin, StrokeStyle};

/// Ramer-Douglas-Peucker polyline simplification.
fn straighten(points: &[[f64; 2]], tolerance: f64) -> Vec<[f64; 2]> {
    if points.len() < 3 {
        return points.to_vec();
    }
    let mut keep = vec![false; points.len()];
    keep[0] = true;
    keep[points.len() - 1] = true;
    let mut stack = vec![(0usize, points.len() - 1)];
    let tol2 = tolerance * tolerance;

    while let Some((a, b)) = stack.pop() {
        let [ax, ay] = points[a];
        let dx = points[b][0] - ax;
        let dy = points[b][1] - ay;
        let len2 = dx * dx + dy * dy;
        let mut worst2 = tol2;
        let mut at: Option<usize> = None;
        for (i, &[px, py]) in points.iter().enumerate().take(b).skip(a + 1) {
            let t = if len2 > 0.0 {
                (((px - ax) * dx + (py - ay) * dy) / len2).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let ex = px - ax - t * dx;
            let ey = py - ay - t * dy;
            let d2 = ex * ex + ey * ey;
            if d2 > worst2 {
                worst2 = d2;
                at = Some(i);
            }
        }
        if let Some(mid) = at {
            keep[mid] = true;
            stack.push((a, mid));
            stack.push((mid, b));
        }
    }

    points
        .iter()
        .enumerate()
        .filter_map(|(i, &p)| keep[i].then_some(p))
        .collect()
}

fn polygon_area(contour: &[[f64; 2]]) -> f64 {
    let n = contour.len();
    if n < 3 {
        return 0.0;
    }
    let mut area = 0.0;
    for i in 0..n {
        let [x0, y0] = contour[i];
        let [x1, y1] = contour[(i + 1) % n];
        area += x0 * y1 - x1 * y0;
    }
    0.5 * area
}

/// Widen an open polyline `points` by half-width `radius` with round joins and
/// round caps, returning a single flat `[x0, y0, x1, y1, ...]` list of corners
/// suitable for pdf.js's `FreeDrawOutline` (outer contour closed, followed by
/// each opposite-wound hole closed and connected back to `edge[0]`).
pub fn compute_stroke_outline(
    points: &[[f64; 2]],
    radius: f64,
    straighten_tol: f64,
    arc_tol: f64,
) -> Vec<f64> {
    if points.len() < 2 || radius <= 0.0 {
        return Vec::new();
    }
    let simplified = straighten(points, straighten_tol);
    if simplified.len() < 2 {
        return Vec::new();
    }

    // Angular step so chord error <= arc_tol: cos(theta/2) = 1 - arc_tol / radius.
    let cos_half = (1.0 - arc_tol / radius.max(arc_tol)).clamp(0.0, 1.0);
    let angle = (2.0 * cos_half.acos()).clamp(0.08, std::f64::consts::FRAC_PI_4);
    let style = StrokeStyle::new(radius * 2.0)
        .line_join(LineJoin::Round(angle))
        .start_cap(LineCap::Round(angle))
        .end_cap(LineCap::Round(angle));

    let shapes = simplified.stroke(style, false);
    if shapes.is_empty() {
        return Vec::new();
    }

    // Collect all contours; pick the largest outer contour as `edge` and keep all
    // holes (wound opposite to `edge` so nonzero fill leaves them empty).
    let mut best_shape_idx = 0usize;
    let mut best_area = -1.0f64;
    for (i, shape) in shapes.iter().enumerate() {
        if let Some(outer) = shape.first() {
            let a = polygon_area(outer).abs();
            if a > best_area {
                best_area = a;
                best_shape_idx = i;
            }
        }
    }

    let shape = &shapes[best_shape_idx];
    let Some(edge) = shape.first() else {
        return Vec::new();
    };
    if edge.is_empty() {
        return Vec::new();
    }

    let edge_sign = polygon_area(edge).signum();
    let mut out: Vec<f64> = Vec::with_capacity((edge.len() + 1) * 2);
    for &[x, y] in edge {
        out.push(x);
        out.push(y);
    }
    out.push(edge[0][0]);
    out.push(edge[0][1]);

    for hole in shape.iter().skip(1) {
        if hole.is_empty() {
            continue;
        }
        let same_winding = polygon_area(hole).signum() == edge_sign;
        if same_winding {
            for &[x, y] in hole.iter().rev() {
                out.push(x);
                out.push(y);
            }
            let last = hole[hole.len() - 1];
            out.push(last[0]);
            out.push(last[1]);
        } else {
            for &[x, y] in hole {
                out.push(x);
                out.push(y);
            }
            out.push(hole[0][0]);
            out.push(hole[0][1]);
        }
        out.push(edge[0][0]);
        out.push(edge[0][1]);
    }

    out
}

// Minimal zero-dep WebAssembly FFI

thread_local! {
    static INPUT_BUF: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    static OUTPUT_BUF: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

/// Resize the reusable input buffer to `len` f64 elements and return its pointer.
#[unsafe(no_mangle)]
pub extern "C" fn alloc_input(len: usize) -> *mut f64 {
    INPUT_BUF.with(|buf| {
        let mut v = buf.borrow_mut();
        v.resize(len, 0.0);
        v.as_mut_ptr()
    })
}

/// Run `compute_stroke_outline` on the first `point_count` `(x, y)` pairs in the
/// input buffer and return the number of output `f64` values written.
#[unsafe(no_mangle)]
pub extern "C" fn stroke_outline(
    point_count: usize,
    radius: f64,
    straighten_tol: f64,
    arc_tol: f64,
) -> usize {
    let result = INPUT_BUF.with(|buf| {
        let v = buf.borrow();
        let count = point_count.min(v.len() / 2);
        let pts: Vec<[f64; 2]> = (0..count).map(|i| [v[2 * i], v[2 * i + 1]]).collect();
        compute_stroke_outline(&pts, radius, straighten_tol, arc_tol)
    });
    OUTPUT_BUF.with(|buf| {
        let mut out = buf.borrow_mut();
        *out = result;
        out.len()
    })
}

/// Pointer to the last `stroke_outline` output buffer (`f64` pairs).
#[unsafe(no_mangle)]
pub extern "C" fn output_ptr() -> *const f64 {
    OUTPUT_BUF.with(|buf| buf.borrow().as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dist_to_segment(ax: f64, ay: f64, bx: f64, by: f64, px: f64, py: f64) -> f64 {
        let dx = bx - ax;
        let dy = by - ay;
        let len2 = dx * dx + dy * dy;
        let t = if len2 > 0.0 {
            (((px - ax) * dx + (py - ay) * dy) / len2).clamp(0.0, 1.0)
        } else {
            0.0
        };
        (px - ax - t * dx).hypot(py - ay - t * dy)
    }

    fn dist_to_polyline(pts: &[[f64; 2]], px: f64, py: f64) -> f64 {
        pts.windows(2)
            .map(|w| dist_to_segment(w[0][0], w[0][1], w[1][0], w[1][1], px, py))
            .fold(f64::INFINITY, f64::min)
    }

    #[test]
    fn sharp_v_keeps_radius_without_spikes() {
        let mut vee = Vec::new();
        for i in 0..=20 {
            vee.push([100.0 + (i as f64) * 5.0, 100.0 + (i as f64) * 10.0]);
        }
        for i in 1..=20 {
            vee.push([200.0 + (i as f64) * 5.0, 300.0 - (i as f64) * 10.0]);
        }
        let flat = compute_stroke_outline(&vee, 6.0, 0.2, 0.05);
        assert!(!flat.is_empty());
        let mut max_y = f64::NEG_INFINITY;
        for &[x, y] in flat.as_chunks::<2>().0 {
            let d = dist_to_polyline(&vee, x, y);
            assert!(d < 6.0 * 1.1, "spike at ({x}, {y}), d={d}");
            max_y = max_y.max(y);
        }
        assert!(max_y > 300.0 - 6.0);
    }

    #[test]
    fn loop_leaves_hole_with_zero_winding_in_center() {
        let mut ring = Vec::new();
        for i in 0..=40 {
            let a = (i as f64 / 40.0) * std::f64::consts::TAU;
            ring.push([500.0 + 100.0 * a.cos(), 500.0 + 100.0 * a.sin()]);
        }
        let flat = compute_stroke_outline(&ring, 6.0, 0.2, 0.05);
        let pts = flat.as_chunks::<2>().0;
        let mut winding = 0i32;
        for w in pts.windows(2) {
            let [ax, ay] = w[0];
            let [bx, by] = w[1];
            if ay <= 500.0
                && by > 500.0
                && (bx - ax) * (500.0 - ay) - (500.0 - ax) * (by - ay) > 0.0
            {
                winding += 1;
            } else if ay > 500.0
                && by <= 500.0
                && (bx - ax) * (500.0 - ay) - (500.0 - ax) * (by - ay) < 0.0
            {
                winding -= 1;
            }
        }
        assert_eq!(winding, 0);
        assert!(
            pts.iter()
                .any(|&[x, y]| (x - 500.0).hypot(y - 500.0) < 100.0 - 5.0)
        );
    }
}
