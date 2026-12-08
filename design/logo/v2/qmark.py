"""MeowQuiz mark: a bold question mark whose hook is a cat head.

Construction (design units, then scaled to fit the 64 box):
- hook: one circle arc + a cubic into a vertical stem, one even stroke, round ends;
- ears: outer edge tangent to the hook's outer circle, fixed apex angle, the
  inner edges meet the hook over a flat arc (the notch); tips rounded by a
  round-join stroke of width w (shape inset by w/2 so the size is exact);
- dot: a circle the width of the stroke, plus a gap that survives 16 px.
Run: python3 qmark.py  -> writes final.svg
"""
from math import sin, cos, acos, radians as R, degrees, sqrt

MINT = "#3DDC97"


def ear(cx, cy, ro, a, dd, apex, side):
    """Apex at angle a (deg from vertical), distance dd; returns apex, outer tangent point, inner hit."""
    A = (cx + side * dd * sin(R(a)), cy - dd * cos(R(a)))
    ta = side * (a + degrees(acos(ro / dd)))
    T1 = (cx + ro * sin(R(ta)), cy - ro * cos(R(ta)))
    ux, uy = T1[0] - A[0], T1[1] - A[1]
    n = sqrt(ux * ux + uy * uy)
    ux, uy = ux / n, uy / n
    r = R(apex) * side  # rotate the outer edge toward the axis by the apex angle
    vx, vy = ux * cos(r) - uy * sin(r), ux * sin(r) + uy * cos(r)
    fx, fy = A[0] - cx, A[1] - cy
    b = fx * vx + fy * vy
    s = -b - sqrt(b * b - (fx * fx + fy * fy - ro * ro))
    return A, T1, (A[0] + s * vx, A[1] + s * vy)


def qmark(r=13.5, sw=11.5, a0=-105, a1=125, k=5, k2=4, stem_gap=4.5, gap=5.5,
          ear_a=32, ear_d=1.52, apex=60, w=4, dr=6.2, top=2.5, bottom=61.5):
    cx, cy = 32.0, 0.0  # build from y=0, fit afterwards
    def pt(a, rr): return (cx + rr * sin(R(a)), cy - rr * cos(R(a)))
    stem = cy + r + stem_gap  # stem end (centre of its round cap)
    dot_y = stem + sw / 2 + gap + dr
    ro = r + sw / 2 - w / 2
    d = ear_d * (r + sw / 2) - w / 2
    ears = [ear(cx, cy, ro, ear_a, d, apex, s) for s in (-1, 1)]
    y0 = min(e[0][1] for e in ears) - w / 2
    y1 = dot_y + dr
    s = (bottom - top) / (y1 - y0)
    T = lambda p: (32 + (p[0] - 32) * s, top + (p[1] - y0) * s)
    f = lambda p: "%.2f %.2f" % T(p)
    n = lambda v: "%.2f" % (v * s)
    P0, P1 = pt(a0, r), pt(a1, r)
    c1 = (P1[0] + k * cos(R(a1)), P1[1] + k * sin(R(a1)))
    hook = f"M{f(P0)}A{n(r)} {n(r)} 0 1 1 {f(P1)}C{f(c1)} {f((cx, stem - k2))} {f((cx, stem))}"
    ear_d_attr = ""
    for (A, T1, T2), side in zip(ears, (-1, 1)):
        # close each ear through the hook's centreline so it fuses with the stroke
        ear_d_attr += f"M{f(A)}L{f(T1)}L{f(pt(side * 80, r))}L{f(pt(side * 5, r))}L{f(T2)}Z"
    cxy = T((cx, dot_y))
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n'
        f'<path d="{hook}" fill="none" stroke="{MINT}" stroke-width="{n(sw)}" stroke-linecap="round"/>'
        f'<path d="{ear_d_attr}" fill="{MINT}" stroke="{MINT}" stroke-width="{n(w)}" stroke-linejoin="round"/>'
        f'<circle cx="{cxy[0]:.2f}" cy="{cxy[1]:.2f}" r="{n(dr)}" fill="{MINT}"/>\n</svg>\n'
    )


if __name__ == "__main__":
    import sys
    if len(sys.argv) > 1:  # exploration: python3 qmark.py out.svg key=value ...
        kw = {k: float(v) for k, v in (a.split("=") for a in sys.argv[2:])}
        open(sys.argv[1], "w").write(qmark(**kw))
    else:
        open("final.svg", "w").write(qmark())
