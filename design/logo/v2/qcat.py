"""Q-cat construction: one ring, two tangent ears, one Q tail; every convex corner
gets the same radius w/2 (shape is built inset by w/2, then filled+stroked with w)."""
from math import sin, cos, asin, acos, atan2, radians as R, degrees, hypot, sqrt


def ear(cx, cy, ro, a, dd, apex, side):
    from math import sin, cos, acos, radians as R, degrees, atan2, sqrt
    A = (cx + side*dd*sin(R(a)), cy - dd*cos(R(a)))
    t = degrees(acos(ro/dd))
    ta = side*(a + t)
    T1 = (cx + ro*sin(R(ta)), cy - ro*cos(R(ta)))
    ux, uy = T1[0]-A[0], T1[1]-A[1]; n = sqrt(ux*ux+uy*uy); ux, uy = ux/n, uy/n
    r = R(apex) * side   # rotate toward the axis
    vx, vy = ux*cos(r) - uy*sin(r), ux*sin(r) + uy*cos(r)
    # ray A + s v meets circle ro: first hit
    fx, fy = A[0]-cx, A[1]-cy
    b = fx*vx + fy*vy; c = fx*fx + fy*fy - ro*ro
    s = -b - sqrt(b*b - c)
    T2 = (A[0]+s*vx, A[1]+s*vy)
    return A, T1, T2

def mark(apex=60, cx=32, cy=35, Ro=22, Ri=11, ear_a=38, ear_d=1.5, tail_a=45, tail_off=0,
         tail_in=4, tail_out=0.5, tail_w=11, w=3, col="#3DDC97"):
    ro, ri = Ro - w/2, Ri + w/2          # inset so the round stroke restores Ro/Ri
    d = ear_d * Ro
    def pt(a, r): return (cx + r*sin(R(a)), cy - r*cos(R(a)))
    AL, T1L, T2L = ear(cx, cy, ro, ear_a, d - w/2, apex, -1)
    AR, T1R, T2R = ear(cx, cy, ro, ear_a, d - w/2, apex, 1)
    f = lambda p: f"{p[0]:.2f} {p[1]:.2f}"
    top = f"L{f(T2L)}A{ro} {ro} 0 0 1 {f(T2R)}"
    outer = f"M{f(T1L)}L{f(AL)}{top}L{f(AR)}L{f(T1R)}A{ro} {ro} 0 1 1 {f(T1L)}Z"
    inner = f"M{cx-ri:.2f} {cy}a{ri} {ri} 0 0 0 {2*ri:.2f} 0a{ri} {ri} 0 0 0 {-2*ri:.2f} 0Z"  # reversed: hole
    # tail: bar along direction tail_a (deg below horizontal), offset perpendicular, inset by w/2
    ux, uy = cos(R(tail_a)), sin(R(tail_a)); nx, ny = -uy, ux
    s0, s1 = Ri - tail_in, Ro + tail_out*(Ro-Ri) - w/2
    hw = tail_w/2 - w/2
    ox, oy = cx + nx*tail_off, cy + ny*tail_off
    P = [(ox+ux*s+nx*h, oy+uy*s+ny*h) for s, h in ((s0, -hw), (s1, -hw), (s1, hw), (s0, hw))]
    tail = "M" + "L".join(f(p) for p in P) + "Z"
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n'
            f'<path d="{outer}{inner}{tail}" fill="{col}" stroke="{col}" stroke-width="{w}" stroke-linejoin="round"/>\n</svg>\n')

if __name__ == "__main__":
    import sys
    # exploration rounds 4-6 (q8, q11..q13); q11 nudged up 0.5 for optical centre is the final
    variants = {
      "q8": dict(ear_a=24, ear_d=1.5, apex=50, tail_off=4, w=4),
      "q11": dict(ear_a=24, ear_d=1.5, apex=50, tail_off=4, w=4, Ri=12),
      "q12": dict(ear_a=22, ear_d=1.48, apex=54, tail_off=5, w=4, Ri=12, tail_w=12),
      "q13": dict(ear_a=24, ear_d=1.5, apex=50, tail_off=3, tail_in=3, tail_out=0.7, w=4, Ri=11.5, tail_a=50),
      "final": dict(cy=34.5, ear_a=24, ear_d=1.5, apex=50, tail_off=4, w=4, Ri=12),
    }
    for n, kw in variants.items():
        open(f"{n}.svg", "w").write(mark(**kw))
