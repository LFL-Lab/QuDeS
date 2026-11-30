# Long-lived JosephsonCircuits.jl worker for the Schematic tab's JosephsonCircuits engine (services/schematic/jc/worker.py).
#
# Reads one JSON request per line on stdin and answers each with one line on stdout, prefixed with MARK so anything
# a package prints can never be mistaken for an answer. Julia is started once and kept, because loading and
# compiling JosephsonCircuits takes much longer than a solve.
#
# Requests (all fields are plain JSON):
#   {"kind": "ping"}
#   {"kind": "solve", "circuit": [[name, node1, node2, value], ...],      # JosephsonCircuits netlist, SI units; a value is
#                                                                         # a number or {"re": .., "im": ..} (a K row names two inductors)
#    "nports": N, "signal_hz": [...],
#    "pump_hz": [...],                                                    # empty: linear solve (hblinsolve)
#    "sources": [{"mode": [1], "port": 1, "current": 1e-8}, ...],
#    "npump": [12], "nmod": [6], "dc": false, "threewave": false, "fourwave": true,
#    "iterations": 1000, "ftol": 1e-8,
#    "junctions": [{"name": "Lj1", "a": "2", "b": "0"}, ...]}             # for the pump-drive read-out
#
# Answer: {"ok": true, ...} or {"ok": false, "error": "..."}.
using JosephsonCircuits
using JSON3

const MARK = "@@QUDES@@ "

reply(d) = (println(stdout, MARK * JSON3.write(d)); flush(stdout))

finite(x::Real) = isfinite(x) ? Float64(x) : nothing

function netlist(rows)
    circuit = Tuple{String,String,String,Any}[]
    for r in rows
        v = r[4]
        value = v isa Integer ? Int(v) : v isa Real ? Float64(v) : complex(Float64(v.re), Float64(v.im))
        push!(circuit, (String(r[1]), String(r[2]), String(r[3]), value))
    end
    return circuit
end

# nested [i][j][k] arrays of the real / imaginary parts of S[row(i), row(j), :]
function cube(S, rows_out, rows_in, part)
    return [[[finite(part(S[ro, ri, k])) for k in 1:size(S, 3)] for ri in rows_in] for ro in rows_out]
end

function solve(req)
    circuit = netlist(req.circuit)
    defs = Dict{Symbol,Any}()
    ws = 2π .* collect(Float64, req.signal_hz)
    pumped = !isempty(req.pump_hz)
    local lin, nonlin
    if pumped
        wp = Tuple(2π .* collect(Float64, req.pump_hz))
        sources = [(mode = Tuple(Int.(s.mode)), port = Int(s.port), current = Float64(s.current)) for s in req.sources]
        sol = hbsolve(ws, wp, sources, Tuple(Int.(req.nmod)), Tuple(Int.(req.npump)), circuit, defs;
            dc = Bool(req.dc), threewavemixing = Bool(req.threewave), fourwavemixing = Bool(req.fourwave),
            iterations = Int(req.iterations), ftol = Float64(req.ftol), keyedarrays = false,
            returnS = true, returnQE = true, returnCM = true)
        lin, nonlin = sol.linearized, sol.nonlinear
    else
        lin = hblinsolve(ws, circuit, defs; keyedarrays = false, returnS = true, returnQE = false, returnCM = false)
        nonlin = nothing
    end

    nm = lin.Nmodes
    sig = lin.signalindex
    pos = [findfirst(==(p), lin.portnumbers) for p in 1:Int(req.nports)]
    row(p, m) = (pos[p] - 1) * nm + m
    ports = 1:Int(req.nports)
    out = Dict{String,Any}("ok" => true, "pumped" => pumped, "nmodes" => nm)

    out["s_re"] = cube(lin.S, [row(p, sig) for p in ports], [row(p, sig) for p in ports], real)
    out["s_im"] = cube(lin.S, [row(p, sig) for p in ports], [row(p, sig) for p in ports], imag)

    # frequency conversion: every other output mode for a signal input, e.g. the idler
    conv = Any[]
    for m in 1:nm
        m == sig && continue
        push!(conv, Dict(
            "mode" => collect(lin.modes[m]),
            "s_re" => cube(lin.S, [row(p, m) for p in ports], [row(p, sig) for p in ports], real),
            "s_im" => cube(lin.S, [row(p, m) for p in ports], [row(p, sig) for p in ports], imag)))
    end
    out["conversion"] = conv
    out["modes"] = [collect(m) for m in lin.modes]
    out["signal_mode"] = collect(lin.modes[sig])

    if pumped
        qe = lin.QE
        ideal = lin.QEideal
        out["qe"] = [[[finite(real(qe[row(i, sig), row(j, sig), k]) / real(ideal[row(i, sig), row(j, sig), k]))
                       for k in 1:size(qe, 3)] for j in ports] for i in ports]
        out["cm"] = [[finite(real(lin.CM[row(i, sig), k])) for k in 1:size(lin.CM, 2)] for i in ports]

        # drive across each junction at every pump tone: the peak phase swing in radians (the flux is in reduced flux
        # quanta, and a two-sided phasor X is the swing 2|X|)
        ntones = length(req.pump_hz)
        drive = Any[]
        nodes = [n for n in nonlin.nodes if n != "0"]
        nmn = nonlin.Nmodes
        flux(node, mi) = node == "0" ? 0.0im : nonlin.nodeflux[(findfirst(==(node), nodes) - 1) * nmn + mi]
        for j in req.junctions
            amps = Float64[]
            for t in 1:ntones
                fundamental = Tuple(i == t ? 1 : 0 for i in 1:ntones)
                mi = findfirst(==(fundamental), nonlin.modes)
                push!(amps, mi === nothing ? 0.0 : 2 * abs(flux(String(j.a), mi) - flux(String(j.b), mi)))
            end
            push!(drive, Dict("name" => String(j.name), "phase" => amps))
        end
        out["junction_drive"] = drive
    end
    return out
end

function handle(line)
    req = JSON3.read(line)
    kind = String(req.kind)
    if kind == "ping"
        return Dict("ok" => true, "version" => string(pkgversion(JosephsonCircuits)),
                    "julia" => string(VERSION), "threads" => Threads.nthreads())
    elseif kind == "solve"
        return solve(req)
    end
    return Dict("ok" => false, "error" => "unknown request $kind")
end

reply(Dict("ready" => true, "version" => string(pkgversion(JosephsonCircuits)), "threads" => Threads.nthreads()))
for line in eachline(stdin)
    isempty(strip(line)) && continue
    try
        reply(handle(line))
    catch e
        msg = sprint(showerror, e)
        reply(Dict("ok" => false, "error" => first(msg, 600)))
    end
end
