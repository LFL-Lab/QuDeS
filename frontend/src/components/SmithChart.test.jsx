import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import SmithChart from './SmithChart.jsx'

// SmithChart draws reflection coefficients Gamma = re + j im on the unit circle (SVG, 400 x 400, the circle of radius
// 180 px centered at (200, 200)). The grid is the usual constant-resistance circles (r = 0.2, 0.5, 1, 2, 5: center
// r/(1+r), radius 1/(1+r)) and constant-reactance arcs (x = +-0.2 ... +-5: center (1, +-1/x), radius 1/x), clipped
// to the unit circle. Each series - {id, label, color, points: [{re, im}]} - is a polyline (dots on every point when
// it has at most 60) and has a legend entry with its color.

const C = 200
const R = 180
const pt = (re, im) => `${C + re * R},${C - im * R}`

describe('SmithChart', () => {
  it('draws the unit circle and the resistance / reactance grid', () => {
    render(<SmithChart series={[]} />)
    const svg = screen.getByRole('img', { name: 'Smith chart' })
    expect(svg.getAttribute('viewBox')).toBe('0 0 400 400')
    const rim = svg.querySelector('circle.smith-rim')
    expect([rim.getAttribute('cx'), rim.getAttribute('cy'), rim.getAttribute('r')]).toEqual(['200', '200', '180'])
    const grid = svg.querySelectorAll('.smith-grid circle')
    expect(grid).toHaveLength(15) // 5 resistance circles + 5 x 2 reactance arcs
    // r = 1: center at Gamma = 0.5, radius 0.5
    expect([...grid].some((c) => c.getAttribute('cx') === '290' && c.getAttribute('r') === '90')).toBe(true)
    // x = +1: center at (1, 1), radius 1
    expect([...grid].some((c) => c.getAttribute('cx') === '380' && c.getAttribute('cy') === '20' && c.getAttribute('r') === '180')).toBe(true)
    expect(svg.querySelector('.smith-grid line')).toHaveAttribute('x1', '20')
    expect(document.querySelectorAll('.smith-legend li')).toHaveLength(0)
  })

  it('plots each series as a polyline in its color, with dots, and lists it in the legend', () => {
    render(<SmithChart series={[
      { id: 's11', label: 'S(1,1)', color: '#2f6fed', points: [{ re: 0, im: 0 }, { re: 1, im: 0 }, { re: 0, im: 1 }] },
      { id: 's22', label: 'S(2,2)', color: '#d64545', points: [{ re: -1, im: 0 }] },
    ]} />)
    const lines = document.querySelectorAll('polyline')
    expect(lines[0].getAttribute('points')).toBe([pt(0, 0), pt(1, 0), pt(0, 1)].join(' '))
    expect(lines[0].closest('g')).toHaveAttribute('stroke', '#2f6fed')
    expect(lines[1].getAttribute('points')).toBe(pt(-1, 0))
    expect(document.querySelectorAll('circle[r="2.4"]')).toHaveLength(4)
    const legend = [...document.querySelectorAll('.smith-legend li')]
    expect(legend.map((li) => li.textContent)).toEqual(['S(1,1)', 'S(2,2)'])
    expect(legend[1].querySelector('.smith-swatch')).toHaveStyle({ background: '#d64545' })
  })

  it('a long series (more than 60 points) is drawn without dots', () => {
    const points = Array.from({ length: 61 }, (_, i) => ({ re: Math.cos(i / 10) / 2, im: Math.sin(i / 10) / 2 }))
    render(<SmithChart series={[{ id: 'a', label: 'A', color: '#000', points }]} />)
    expect(document.querySelectorAll('circle[r="2.4"]')).toHaveLength(0)
    expect(document.querySelector('polyline').getAttribute('points').split(' ')).toHaveLength(61)
  })
})
