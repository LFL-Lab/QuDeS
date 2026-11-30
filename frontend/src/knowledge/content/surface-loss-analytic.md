---
id: surface-loss-analytic
title: Path 1 - conformal map (CPW, pad pair)
section: surface-loss
order: 2
summary: Closed-form surface field of zero-thickness coplanar metal on a thick substrate, integrated up to an edge cutoff - participation of MA, MS, SA and the substrate in milliseconds, with a size scan.
module: /modules/surface-loss
code: backend/services/surface_loss/analytic.py
status: Analytic reference
---

## Input

- Kind: `cpw` (center width $w$, gap $g$, infinite ground) or `pads` (two pads of width $w$, a gap $s$ between them, no
  ground);
- $\varepsilon_s$; per interface $t$, $\varepsilon_i$, $\tan\delta_i$; edge cutoff $d$ (default: the thinnest $t$);
  substrate $\tan\delta$; optional frequency.

## What is done

### 1. Geometry

Metal edges on the surface ($y = 0$) at $|x| = a$ and $|x| = b$:

$$\text{CPW: } a = \frac w2,\ b = \frac w2 + g, \qquad \text{pads: } a = \frac s2,\ b = \frac s2 + w, \qquad k = \frac ab,\quad k' = \sqrt{1 - k^2}$$

### 2. The surface field

For zero-thickness metal between a thick substrate and vacuum, the quasi-static potential is the same function above
and below the surface (scaled), and on the surface (Schwarz-Christoffel map of the two-slot geometry):

$$|E(x)| = \frac{E_0}{\sqrt{\big|(x^2 - a^2)(x^2 - b^2)\big|}}$$

normal to the surface on the metal, along it in the gaps. $E_0$ is fixed by $\int_\text{slot}E\,dx = V$:

$$\text{CPW (center at } V\text{): } E_0 = \frac{V\,b}{K(k')}, \qquad \text{pads (}\pm V/2\text{): } E_0 = \frac{V\,b}{2K(k)}$$

with $K$ the complete elliptic integral of the first kind.

### 3. Capacitance and energy

$$C_\text{CPW} = 2\varepsilon_0(\varepsilon_s + 1)\frac{K(k)}{K(k')}, \qquad C_\text{pads} = \frac{\varepsilon_0(\varepsilon_s + 1)}{2}\,\frac{K(k')}{K(k)}, \qquad U = \tfrac12 CV^2$$

### 4. The integrals, cut off at the edges

Over both halves ($x < 0$ mirrors $x > 0$), each edge cut off at distance $d$, by adaptive quadrature (relative
tolerance $10^{-10}$):

$$I_\text{metal} = 2E_0^2\left[\int_0^{a-d} + \int_{b+d}^{\infty}\right]\frac{dx}{\lvert(x^2-a^2)(x^2-b^2)\rvert}\ \ (\text{CPW}), \qquad I_\text{gaps} = 2E_0^2\int_{a+d}^{b-d}\frac{dx}{\lvert(x^2-a^2)(x^2-b^2)\rvert}$$

(for pads the metal and gap ranges swap). $d$ must be below half the narrowest feature.

### 5. Participation

$$p_\text{MA} = \frac{\varepsilon_0 t_\text{MA}}{2\varepsilon_\text{MA}}\frac{I_\text{metal}}{U}, \qquad p_\text{MS} = \frac{\varepsilon_0\varepsilon_s^2 t_\text{MS}}{2\varepsilon_\text{MS}}\frac{I_\text{metal}}{U}, \qquad p_\text{SA} = \frac{\varepsilon_0\varepsilon_\text{SA}t_\text{SA}}{2}\frac{I_\text{gaps}}{U}, \qquad p_\text{sub} = \frac{\varepsilon_s}{\varepsilon_s + 1}$$

(the substrate's share is that of the field energy below the surface).

### 6. Q, T1 and the scan

$Q_i = 1/(p_i\tan\delta_i)$, $1/Q = \sum_i p_i\tan\delta_i$, $T_1 = Q/2\pi f$. The **scan** multiplies $w$ and $g$
together by 0.25-4 (17 points, cutoff fixed) to show how much a bigger line buys: $p_\text{surface}$ falls roughly as
$\ln(\text{size}/d)/\text{size}$.

## Output

Each interface's $p$, $Q$; substrate $p$, $Q$; $p_\text{surface}$; $Q_\text{total}$; $T_1$; $C$ per length; the scan.

## Limits

> **Limit**
> - Zero-thickness metal: no sidewalls, so MA reads low against a film of finite thickness.
> - Infinite substrate and ground; vacuum above (no flip chip).

## References

- C. P. Wen (1969), [doi:10.1109/TMTT.1969.1127105](https://doi.org/10.1109/TMTT.1969.1127105). The CPW conformal map
  and $C$.
- R. Simons, *Coplanar Waveguide Circuits, Components, and Systems* (Wiley, 2001) -
  [doi:10.1002/0471224758](https://doi.org/10.1002/0471224758). Conformal maps of coplanar strips.
- J. Wenner et al. (2011), [doi:10.1063/1.3637047](https://doi.org/10.1063/1.3637047),
  [arXiv:1107.4698](https://arxiv.org/abs/1107.4698). Thin-layer forms and the edge cutoff.
- C. Wang et al. (2015), [doi:10.1063/1.4934486](https://doi.org/10.1063/1.4934486),
  [arXiv:1509.01854](https://arxiv.org/abs/1509.01854).
