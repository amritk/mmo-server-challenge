//! The referee's answers for the inputs src/core-check.ts uses.
use tide::core::{core, step_pos, unit_dir, HotspotPath};
use tide::map::TerrainMap;
use tide::rng::SplitMix64;

fn main() {
    let open = TerrainMap::open();
    let mut h = HotspotPath::new(42, &open);
    for k in 0..40 {
        println!("hot {} {} {}", k, h.x.to_bits() as i64, h.y.to_bits() as i64);
        h.advance(&open);
    }
    let mut r = SplitMix64(7);
    let (a, b) = (r.next_u64(), r.next_u64());
    println!("sm {a} {b}");
    let (mut x, mut y) = (4999.5f32, 3.25f32);
    let dxs = [1.0f32, -0.3, 0.7071, 3.0, 0.0, -2.5, 2e30, 3e38];
    let dys = [0.0f32, 0.9, 0.7071, -4.0, 1.0, -0.1, -1e30, 3e38];
    for i in 0..dxs.len() {
        let (ux, uy) = unit_dir(dxs[i], dys[i]);
        if ux != 0.0 || uy != 0.0 {
            for _ in 0..1000 {
                (x, y) = step_pos(x, y, ux, uy);
            }
        }
        println!("mv {} {} {}", i, x.to_bits() as i32, y.to_bits() as i32);
    }
    // the draw d in [0, 1000) as the middle of its slice of [0, 1)
    let mut counts = [0i32; 6];
    for d in 0..1000 {
        counts[core().roll((d as f64 + 0.5) / 1000.0)] += 1;
    }
    println!("use {} {} {} {} {} {}", counts[0], counts[1], counts[2], counts[3], counts[4], counts[5]);
}
