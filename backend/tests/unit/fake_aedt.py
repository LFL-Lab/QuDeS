"""A fake pyaedt for testing backend/services/ansys_build.py without Ansys.

Only what ansys_build.py really calls is modeled. Every call that changes
the model is appended, in order, to one shared call log (`World.calls`), so
tests can assert both *what* the build asked AEDT to do and *in which order*.

Geometry is kept deliberately simple: each object has an axis-aligned
bounding box (model units = mm, like AEDT with model_units='mm') and an
optional list of faces. A GDS import creates one object per rectangle the
test registered for that (file, layer) - see `World.gds` - placed at the
elevation / thickness the build passed, which is all the build needs to
match imported objects to GDS bodies and junctions.

Layout:
  World        - shared state: call log, registered GDS content, the apps,
                 the AEDT project / desktop fakes. One per test.
  FakeApp      - an Hfss / Q3d / Maxwell3d design (app[...] = variables,
                 ports, boundaries, setups, sweeps, export functions).
  FakeModeler  - app.modeler: objects, boxes, rectangles, polylines,
                 booleans, the oeditor (face / vertex queries).
  FakeMesh     - app.mesh.assign_length_mesh.
  install()    - puts fake `ansys.aedt.core` modules in sys.modules so the
                 build's `from ansys.aedt.core import Hfss` gets the fakes.

Also helpers to build a Builder with a small, valid job (make_builder).
"""
from __future__ import annotations

import copy
import sys
import types
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class Call:
    name: str
    args: tuple
    kwargs: dict

    def __getitem__(self, key):  # call['name'] -> kwarg, call[0] -> positional
        return self.args[key] if isinstance(key, int) else self.kwargs[key]


# ---------------------------------------------------------------------- objects

@dataclass
class FakeFace:
    id: int
    center: list  # mm
    area: float
    vertices: list = field(default_factory=list)  # [(x, y, z)] mm
    loops: list = field(default_factory=list)  # its boundary loops ([outer, *holes], each [(x, y, z)] mm)


class FakeObject:
    def __init__(self, world: 'World', name: str, bbox_mm: list, material: str | None = None):
        self._world = world
        self._name = name
        self.bounding_box = list(bbox_mm)
        self._material = material
        self.faces: list[FakeFace] = []
        self.model = True

    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, new):
        old = self._name
        objs = self._world.objects
        objs[new] = objs.pop(old)
        self._name = new
        self._world.log('rename', old, new)

    @property
    def material_name(self):
        return self._material

    @material_name.setter
    def material_name(self, value):
        self._material = value
        self._world.log('set_material', self._name, value)

    def __repr__(self):
        return f'<FakeObject {self._name}>'


def _union_bbox(boxes):
    return [min(b[0] for b in boxes), min(b[1] for b in boxes), min(b[2] for b in boxes),
            max(b[3] for b in boxes), max(b[4] for b in boxes), max(b[5] for b in boxes)]


def _touch(a, b, tol=1e-9):
    return all(a[i] <= b[i + 3] + tol and b[i] <= a[i + 3] + tol for i in range(3))


class FakeOEditor:
    """The raw AEDT 3D modeler editor: face / vertex queries by id."""

    def __init__(self, world):
        self._world = world

    def GetFaceIDs(self, name):  # noqa: N802 - AEDT API name
        return [str(f.id) for f in self._world.objects[name].faces]

    def GetVertexIDsFromFace(self, fid):  # noqa: N802
        face = self._world.faces[int(fid)]
        return [str(self._world.vertex_id(v)) for v in face.vertices]

    def GetVertexPosition(self, vid):  # noqa: N802
        return [str(c) for c in self._world.vertices[int(vid)]]

    def GetEdgeIDsFromFace(self, fid):  # noqa: N802
        face = self._world.faces[int(fid)]
        return [str(self._world.edge_id(a, b)) for loop in (face.loops or [face.vertices])
                for a, b in zip(loop, loop[1:] + loop[:1])]

    def GetVertexIDsFromEdge(self, eid):  # noqa: N802
        return [str(self._world.vertex_id(v)) for v in self._world.edges[int(eid)]]


class FakeModeler:
    def __init__(self, world):
        self._world = world
        self.oeditor = FakeOEditor(world)
        self._units = None
        # Real AEDT deletes the tool objects of an imprint with keep_originals=False.
        self.imprint_consumes_tools = True
        self.imprint_hook = None  # callable(targets, tools) run by imprint()
        self.separate_as = None  # list of bbox_mm lists: overrides separate_bodies()

    @property
    def model_units(self):
        return self._units

    @model_units.setter
    def model_units(self, value):
        self._units = value
        self._world.log('modeler.model_units', value)

    @property
    def object_names(self):
        return list(self._world.objects)

    def __getitem__(self, name):
        return self._world.objects[name]

    def get_bodynames_from_position(self, position, units=None, include_non_model=True):
        """Objects whose bounding box holds the point (mm), as AEDT's GetBodyNamesByPosition."""
        x, y, z = (float(str(v).replace('mm', '')) for v in position)
        tol = 1e-9
        return [n for n, o in self._world.objects.items()
                if all(o.bounding_box[k] - tol <= v <= o.bounding_box[k + 3] + tol for k, v in enumerate((x, y, z)))]

    def create_box(self, origin, sizes, name=None, material=None):
        self._world.log('modeler.create_box', origin, sizes, name=name, material=material)
        bbox = list(origin) + [o + s for o, s in zip(origin, sizes)]
        obj = self._world.add_object(name, bbox, material)
        # Six outer faces, centered on each side.
        x0, y0, z0, x1, y1, z1 = bbox
        cx, cy, cz = (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2
        for c in ([x0, cy, cz], [x1, cy, cz], [cx, y0, cz], [cx, y1, cz], [cx, cy, z0], [cx, cy, z1]):
            self._world.add_face(obj.name, [], center=c, area=1.0)
        return obj

    def create_cylinder(self, orientation, origin, radius, height, num_sides=0, name=None, material=None):
        self._world.log('modeler.create_cylinder', orientation, list(origin), radius, height, num_sides=num_sides, name=name,
                        material=material)
        x, y, z = origin
        return self._world.add_object(name, [x - radius, y - radius, z, x + radius, y + radius, z + height], material)

    def create_rectangle(self, plane, origin, sizes, name=None):
        self._world.log('modeler.create_rectangle', plane, origin, sizes, name=name)
        x, y, z = origin
        a, b = sizes
        if plane == 'XY':
            bbox = [x, y, z, x + a, y + b, z]
        elif plane == 'YZ':
            bbox = [x, y, z, x, y + a, z + b]
        else:  # ZX: sizes are (dz, dx)
            bbox = [x, y, z, x + b, y, z + a]
        obj = self._world.add_object(name, bbox)
        c = [(bbox[0] + bbox[3]) / 2, (bbox[1] + bbox[4]) / 2, (bbox[2] + bbox[5]) / 2]
        self._world.add_face(obj.name, [], center=c, area=abs(a * b))
        return obj

    def create_polyline(self, points, name=None, cover_surface=False, close_surface=False, **kw):
        self._world.log('modeler.create_polyline', [list(p) for p in points], name=name,
                        cover_surface=cover_surface, close_surface=close_surface, **kw)
        bbox = _union_bbox([list(p) + list(p) for p in points])
        return self._world.add_object(name, bbox)

    def subtract(self, blank, tools, keep_originals=True):
        self._world.log('modeler.subtract', blank, list(tools), keep_originals=keep_originals)
        if not keep_originals:
            self._world.remove(tools)
        return True

    def imprint(self, targets, tools, keep_originals=False):
        self._world.log('modeler.imprint', list(targets), list(tools), keep_originals=keep_originals)
        if self.imprint_hook:
            self.imprint_hook(targets, tools)
        if not keep_originals and self.imprint_consumes_tools:
            self._world.remove(tools)
        return True

    def unite(self, names):
        self._world.log('modeler.unite', list(names))
        first = self._world.objects[names[0]]
        first._fragments = [list(self._world.objects[n].bounding_box) for n in names]
        first.bounding_box = _union_bbox(first._fragments)
        self._world.remove(names[1:])
        return first.name

    def separate_bodies(self, name):
        """Connected bodies: touching fragments rejoin, separate ones stay apart."""
        self._world.log('modeler.separate_bodies', name)
        obj = self._world.objects[name]
        if self.separate_as is not None:
            groups = [list(b) for b in self.separate_as]
        elif self._world.fragments_apart:  # each imported polygon its own body, even inside another's box
            groups = [list(f) for f in getattr(obj, '_fragments', [obj.bounding_box])]
        else:
            frags = getattr(obj, '_fragments', [obj.bounding_box])
            groups = []
            for f in frags:
                hit = [g for g in groups if _touch(g, f)]
                merged = _union_bbox([f] + hit)
                groups = [g for g in groups if g not in hit] + [merged]
        if not groups:
            return []
        obj.bounding_box = groups[0]
        out = [obj]
        for i, g in enumerate(groups[1:], 1):
            out.append(self._world.add_object(f'{name}_Separate{i}', g, obj.material_name))
        return out

    def delete(self, names):
        self._world.log('modeler.delete', list(names))
        self._world.remove(names)
        return True

    def purge_history(self, names):
        self._world.log('modeler.purge_history', list(names))
        return True


class Fake2DModeler(FakeModeler):
    """The 2D Extractor's modeler: sketches in the XY plane, create_rectangle(origin, sizes, name, material)."""

    def create_rectangle(self, origin, sizes, name=None, material=None, **kw):
        self._world.log('modeler.create_rectangle', list(origin), list(sizes), name=name, material=material, **kw)
        x, y, z = origin
        a, b = sizes
        obj = self._world.add_object(name, [x, y, z, x + a, y + b, z], material)
        self._world.add_face(obj.name, [], center=[x + a / 2, y + b / 2, z], area=abs(a * b))
        return obj


class FakeMesh:
    def __init__(self, world):
        self._world = world

    def assign_length_mesh(self, assignment, inside_selection=True, maximum_length=None, maximum_elements=1000,
                           name=None):
        self._world.log('mesh.assign_length_mesh', list(assignment), inside_selection=inside_selection,
                        maximum_length=maximum_length, maximum_elements=maximum_elements, name=name)
        return types.SimpleNamespace(name=name)


class FakeBoundary:
    """A boundary / excitation: `props` like pyaedt's BoundaryObject."""

    def __init__(self, world, name, props=None):
        self._world = world
        self.name = name
        self.props = props if props is not None else {}
        self.auto_update = True

    def update(self):
        self._world.log('boundary.update', self.name, props=copy.deepcopy(self.props))
        return True

    def __bool__(self):
        return True


class FakeMaterial:
    def __init__(self, name):
        self.name = name
        self.permittivity = None
        self.dielectric_loss_tangent = None
        self.conductivity = None
        self.mass_density = None
        self.thermal_conductivity = None


class FakeMaterials:
    LIBRARY = ('vacuum', 'pec', 'silicon', 'sapphire', 'copper', 'aluminum')

    def __init__(self, world):
        self._world = world
        self.materials = {n: FakeMaterial(n) for n in self.LIBRARY}

    def exists_material(self, name):
        return name in self.materials

    def __getitem__(self, name):
        return self.materials[name]

    def duplicate_material(self, src, name):
        self._world.log('materials.duplicate_material', src, name)
        m = copy.copy(self.materials[src])
        m.name = name
        self.materials[name] = m
        return m

    def add_material(self, name):
        self._world.log('materials.add_material', name)
        m = FakeMaterial(name)
        self.materials[name] = m
        return m


class FakeSetup:
    def __init__(self, world, name, kwargs):
        object.__setattr__(self, '_world', world)
        object.__setattr__(self, 'name', name)
        object.__setattr__(self, 'kwargs', kwargs)
        object.__setattr__(self, 'props', {'Cap': {}})

    def update(self):
        self._world.log('setup.update', self.name, props=copy.deepcopy(self.props))
        return True

    def __setattr__(self, key, value):
        self._world.log('setup.set', self.name, key, value)
        object.__setattr__(self, key, value)


class FakeSolution:
    def __init__(self, world):
        self._world = world

    def ExportEigenmodes(self, solution, variation, path):  # noqa: N802
        self._world.log('osolution.ExportEigenmodes', solution, variation, path)
        Path(path).write_text(self._world.eigenmodes_text, encoding='utf-8')


class PLANE:
    XY, YZ, ZX = 'XY', 'YZ', 'ZX'


class FakeODesign:
    def __init__(self, world):
        self._world = world

    def ChangeProperty(self, props):  # noqa: N802 - AEDT API name
        self._world.log('ChangeProperty', props)


class FakeApp:
    """One AEDT design (what Hfss(...), Q3d(...), Maxwell3d(...) return)."""

    PLANE = PLANE

    def __init__(self, world: 'World | None' = None, kind='Hfss', project=None, design='Design1',
                 solution_type=None):
        self.world = world or World()
        self.kind = kind
        self.project = project
        self.design_name = design
        self.solution_type = solution_type
        self.modeler = Fake2DModeler(self.world) if kind == 'Q2d' else FakeModeler(self.world)
        self.mesh = FakeMesh(self.world)
        self.materials = FakeMaterials(self.world)
        self.osolution = FakeSolution(self.world)
        self.variables: dict[str, str] = {}
        self.ports: list[FakeBoundary] = []
        self._excitations = None
        self.fail: set[str] = set()  # method names that return a failure (None / False)
        self.odesign = FakeODesign(self.world)
        self.world.apps.append(self)

    # shared state shortcuts
    @property
    def calls(self):
        return self.world.calls

    @property
    def oproject(self):
        return self.world.project

    def _ok(self, method, value):
        return None if method in self.fail else value

    # variables: app['Lj1'] = '10nH'
    def __setitem__(self, key, value):
        self.world.log('set_variable', key, value)
        self.variables[key] = value

    def __getitem__(self, key):
        return self.variables[key]

    # geometry
    def import_gds_3d(self, path, layers, units='um', import_method=1):
        self.world.log('import_gds_3d', path, dict(layers), units=units, import_method=import_method)
        for layer, (elev, thick) in layers.items():
            for i, r in enumerate(self.world.gds.get((str(path), int(layer)), [])):
                x0, y0, x1, y1 = r
                self.world.counter += 1
                name = f'{Path(str(path)).stem}_L{layer}_{self.world.counter:03d}'
                self.world.add_object(name, [x0 / 1000, y0 / 1000, elev / 1000, x1 / 1000, y1 / 1000,
                                             (elev + thick) / 1000])
        return 'import_gds_3d' not in self.fail

    # boundaries / excitations
    def _port(self, method, name, props):
        port = FakeBoundary(self.world, name, props)
        if method not in self.fail:
            self.ports.append(port)
        return self._ok(method, port)

    def lumped_port(self, assignment=None, integration_line=None, impedance=50, name=None, renormalize=True,
                    deembed=False, **kw):
        self.world.log('lumped_port', assignment=assignment, integration_line=integration_line, impedance=impedance,
                       name=name, renormalize=renormalize, deembed=deembed, **kw)
        return self._port('lumped_port', name, {'Modes': {'Mode1': {'ModeNum': 1}}})

    def wave_port(self, assignment=None, integration_line=None, modes=1, impedance=50, name=None,
                  renormalize=True, deembed=0, **kw):
        self.world.log('wave_port', assignment=assignment, integration_line=integration_line, modes=modes,
                       impedance=impedance, name=name, renormalize=renormalize, deembed=deembed, **kw)
        return self._port('wave_port', name, {'Modes': {f'Mode{i + 1}': {'ModeNum': i + 1} for i in range(modes)}})

    def assign_lumped_rlc_to_sheet(self, assignment, start_direction=None, name=None, rlc_type='Parallel', **kw):
        self.world.log('assign_lumped_rlc_to_sheet', assignment, start_direction=start_direction, name=name,
                       rlc_type=rlc_type, **kw)
        return self._ok('assign_lumped_rlc_to_sheet', FakeBoundary(self.world, name, {}))

    def assign_perfect_e(self, assignment, name=None, **kw):
        self.world.log('assign_perfect_e', list(assignment), name=name)
        return FakeBoundary(self.world, name)

    def assign_finite_conductivity(self, assignment, material=None, name=None, **kw):
        self.world.log('assign_finite_conductivity', list(assignment), material=material, name=name)
        return FakeBoundary(self.world, name)

    def assign_thin_conductor(self, assignment, material=None, thickness=None, name=None, **kw):
        self.world.log('assign_thin_conductor', list(assignment), material=material, thickness=thickness, name=name)
        return FakeBoundary(self.world, name)

    def assign_radiation_boundary_to_faces(self, faces, name=None):
        self.world.log('assign_radiation_boundary_to_faces', list(faces), name=name)
        return FakeBoundary(self.world, name)

    def assign_single_conductor(self, assignment=None, name=None, conductor_type='SignalLine', solve_option='SolveOnBoundary',
                                thickness=None, unit='mm', **kw):
        self.world.log('assign_single_conductor', list(assignment or []), name=name, conductor_type=conductor_type,
                       solve_option=solve_option)
        return FakeBoundary(self.world, name, {'type': conductor_type, 'objects': list(assignment or [])})

    def assign_net(self, assignment, net_name=None, net_type='Signal'):
        self.world.log('assign_net', list(assignment), net_name=net_name, net_type=net_type)
        return FakeBoundary(self.world, net_name)

    def assign_voltage(self, assignment, amplitude=None, name=None):
        self.world.log('assign_voltage', assignment, amplitude=amplitude, name=name)
        return FakeBoundary(self.world, name)

    def assign_current(self, assignment, amplitude=None, name=None):
        self.world.log('assign_current', assignment, amplitude=amplitude, name=name)
        return FakeBoundary(self.world, name)

    @property
    def excitation_names(self):
        if self._excitations is not None:
            if isinstance(self._excitations, Exception):
                raise self._excitations
            return self._excitations
        return [f'{p.name}:1' for p in self.ports]

    @excitation_names.setter
    def excitation_names(self, value):
        self._excitations = value

    def edit_sources(self, assignment=None, include_port_post_processing=False, cg=None, **kw):
        if cg is not None:  # Q3D / Q2D: {net: (magnitude, phase)}
            self.world.log('edit_sources', dict(cg), cg=True)
            return 'edit_sources' not in self.fail
        self.world.log('edit_sources', dict(assignment), include_port_post_processing=include_port_post_processing)
        return 'edit_sources' not in self.fail

    # setups / solve / export
    def create_setup(self, name=None, **kw):
        self.world.log('create_setup', name, **kw)
        return FakeSetup(self.world, name, kw)

    def create_linear_count_sweep(self, **kw):
        self.world.log('create_linear_count_sweep', **kw)
        return True

    def save_project(self):
        self.world.log('save_project')
        return True

    def analyze_setup(self, setup):
        self.world.log('analyze_setup', setup)
        return 'analyze_setup' not in self.fail

    def export_touchstone(self, setup=None, sweep=None, output_file=None):
        self.world.log('export_touchstone', setup=setup, sweep=sweep, output_file=output_file)
        if 'export_touchstone' not in self.fail:
            Path(output_file).write_text('! touchstone\n', encoding='utf-8')
        return True

    def export_matrix_data(self, file_name, problem_type=None, setup=None, sweep=None, c_unit=None, **kw):
        self.world.log('export_matrix_data', file_name, problem_type=problem_type, setup=setup, sweep=sweep,
                       c_unit=c_unit)
        if 'export_matrix_data' in self.fail:
            return False
        Path(file_name).write_text(self.world.cap_text, encoding='utf-8')
        return True


# ---------------------------------------------------------------------- desktop

class FakeProject:
    """The AEDT project (oproject): its designs and save."""

    def __init__(self, world, name='project', designs=()):
        self._world = world
        self.name = name
        self.designs = list(designs)

    def GetName(self):  # noqa: N802
        return self.name

    def GetTopDesignList(self):  # noqa: N802
        return list(self.designs)

    def DeleteDesign(self, name):  # noqa: N802
        self._world.log('project.DeleteDesign', name)
        self.designs.remove(name)

    def Save(self):  # noqa: N802
        self._world.log('project.Save')


class FakeODesktop:
    def __init__(self, world):
        self._world = world

    def GetProjectList(self):  # noqa: N802
        """Answers from World.project_list_answers (None / an Exception = busy), then a list."""
        self._world.log('odesktop.GetProjectList')
        if self._world.project_list_answers:
            a = self._world.project_list_answers.pop(0)
            if isinstance(a, Exception):
                raise a
            return a
        return [self._world.project.name]

    def OpenProject(self, path):  # noqa: N802
        self._world.log('odesktop.OpenProject', path)
        return self._world.project


class FakeDesktop:
    aedt_version_id = '2025.1'

    def __init__(self, world, **kw):
        self._world = world
        self.kwargs = kw
        self.odesktop = FakeODesktop(world)
        world.log('Desktop', **kw)

    def release_desktop(self, close_projects=True, close_on_exit=True):
        self._world.log('desktop.release_desktop', close_projects=close_projects, close_on_exit=close_on_exit)
        if self._world.release_error:
            raise self._world.release_error
        return True


# ---------------------------------------------------------------------- world

class World:
    """Everything one fake AEDT session knows: objects, faces, the call log."""

    def __init__(self):
        self.calls: list[Call] = []
        self.objects: dict[str, FakeObject] = {}
        self.faces: dict[int, FakeFace] = {}
        self.vertices: dict[int, tuple] = {}
        self._vid: dict[tuple, int] = {}
        self.edges: dict[int, tuple] = {}
        self._eid: dict[tuple, int] = {}
        self.gds: dict[tuple, list] = {}  # (gds path, layer) -> [(x0, y0, x1, y1) um]
        self.fragments_apart = False  # separate_bodies keeps every imported polygon apart (a pad inside a plane's box)
        self.counter = 0
        self.apps: list[FakeApp] = []
        self.project = FakeProject(self)
        self.project_list_answers: list = []
        self.release_error: Exception | None = None
        self.eigenmodes_text = ''
        self.cap_text = ''
        self.desktops: list[FakeDesktop] = []

    # log
    def log(self, _call, *args, **kwargs):
        self.calls.append(Call(_call, args, kwargs))

    def names(self) -> list[str]:
        return [c.name for c in self.calls]

    def find(self, name) -> list[Call]:
        return [c for c in self.calls if c.name == name]

    def index(self, name, pred=None) -> int:
        """Position of the first call `name` (matching `pred`) in the log."""
        for i, c in enumerate(self.calls):
            if c.name == name and (pred is None or pred(c)):
                return i
        raise AssertionError(f'no call {name} in {self.names()}')

    def meshes(self) -> dict[str, Call]:
        """Length meshes by name."""
        return {c['name']: c for c in self.find('mesh.assign_length_mesh')}

    # geometry
    def add_object(self, name, bbox_mm, material=None) -> FakeObject:
        assert name not in self.objects, f'duplicate object {name}'
        obj = FakeObject(self, name, bbox_mm, material)
        self.objects[name] = obj
        return obj

    def remove(self, names):
        for n in names:
            self.objects.pop(n, None)

    def vertex_id(self, xyz) -> int:
        key = tuple(round(float(c), 12) for c in xyz)
        if key not in self._vid:
            vid = 10000 + len(self._vid)
            self._vid[key] = vid
            self.vertices[vid] = key
        return self._vid[key]

    def edge_id(self, a, b) -> int:
        key = tuple(sorted((tuple(round(float(c), 12) for c in a), tuple(round(float(c), 12) for c in b))))
        if key not in self._eid:
            eid = 50000 + len(self._eid)
            self._eid[key] = eid
            self.edges[eid] = key
        return self._eid[key]

    def add_face(self, obj_name, vertices_mm, center=None, area=1.0, holes=()) -> FakeFace:
        fid = 1 + len(self.faces)
        if center is None and vertices_mm:
            center = [sum(v[i] for v in vertices_mm) / len(vertices_mm) for i in range(3)]
        loops = [[tuple(v) for v in vertices_mm]] + [[tuple(v) for v in h] for h in holes]
        face = FakeFace(fid, list(center), area, [v for loop in loops for v in loop], loops)
        self.faces[fid] = face
        self.objects[obj_name].faces.append(face)
        return face

    def add_rect_face_um(self, obj_name, x0, y0, x1, y1, z_um=0.0) -> FakeFace:
        """A horizontal rectangular face given in um (vertices at its corners)."""
        z = z_um / 1000
        pts = [(x0 / 1000, y0 / 1000, z), (x1 / 1000, y0 / 1000, z), (x1 / 1000, y1 / 1000, z),
               (x0 / 1000, y1 / 1000, z)]
        return self.add_face(obj_name, pts, area=abs((x1 - x0) * (y1 - y0)) / 1e6)

    # app factories (what the fake ansys.aedt.core module hands out)
    def Hfss(self, project=None, design=None, solution_type=None, **kw):  # noqa: N802
        return FakeApp(self, 'Hfss', project, design, solution_type)

    def Q3d(self, project=None, design=None, **kw):  # noqa: N802
        return FakeApp(self, 'Q3d', project, design)

    def Q2d(self, project=None, design=None, **kw):  # noqa: N802
        return FakeApp(self, 'Q2d', project, design)

    def Maxwell3d(self, project=None, design=None, solution_type=None, **kw):  # noqa: N802
        return FakeApp(self, 'Maxwell3d', project, design, solution_type)

    def Desktop(self, **kw):  # noqa: N802
        d = FakeDesktop(self, **kw)
        self.desktops.append(d)
        return d


def install(monkeypatch, world: World | None = None) -> World:
    """Fake `ansys.aedt.core` (and its settings module) in sys.modules, so
    the build's in-function imports get the fakes - the real pyaedt is never
    imported, so nothing can start AEDT."""
    world = world or World()
    core = types.ModuleType('ansys.aedt.core')
    core.Hfss, core.Q3d, core.Maxwell3d, core.Desktop = world.Hfss, world.Q3d, world.Maxwell3d, world.Desktop
    core.Q2d = world.Q2d
    settings_mod = types.ModuleType('ansys.aedt.core.generic.settings')
    settings_mod.settings = types.SimpleNamespace(enable_error_handler=True)
    world.aedt_settings = settings_mod.settings
    monkeypatch.setitem(sys.modules, 'ansys.aedt.core', core)
    monkeypatch.setitem(sys.modules, 'ansys.aedt.core.generic', types.ModuleType('ansys.aedt.core.generic'))
    monkeypatch.setitem(sys.modules, 'ansys.aedt.core.generic.settings', settings_mod)
    return world


class FakeClock:
    """Replaces ansys_build.time: time() advances only through sleep()."""

    def __init__(self, t0=1000.0):
        self.now = t0
        self.sleeps: list[float] = []

    def time(self):
        return self.now

    def sleep(self, s):
        self.sleeps.append(s)
        self.now += s


# ---------------------------------------------------------------------- builder

GDS = 'design.gds'

# One 1 x 1 mm chip centered on the origin.
CHIP = [-0.5, -0.5, 0.5, 0.5]

# Layer 1: a signal pad (x -100..-20 um) and a ground body (x 20..400 um).
PAD = (-100.0, -50.0, -20.0, 50.0)
GROUND = (20.0, -400.0, 400.0, 400.0)


def layer_row(layer=1, name='metal', thickness=150, model='solid', elevation=0, material='pec', include=True):
    return {'layer': layer, 'name': name, 'thickness': thickness, 'model': model, 'elevation': elevation,
            'material': material, 'include': include}


def default_model(**over):
    m = {'substrate_thickness': 500, 'substrate_material': 'silicon', 'substrate_permittivity': 11.45,
         'margin_x': 0, 'margin_y': 0, 'vacuum_below': 500, 'vacuum_above': 1000,
         'layers': [layer_row()], 'junctions': []}
    m.update(over)
    return m


def default_gds(**over):
    g = {'layers': {1: 2}, 'junctions': [], 'junction_layer': None, 'offset_um': [0.0, 0.0],
         'bodies': {1: [{'bbox_um': list(PAD), 'components': ['Q1'], 'is_ground': False, 'mesh_um': None},
                        {'bbox_um': list(GROUND), 'components': [], 'is_ground': True, 'mesh_um': None}]}}
    g.update(over)
    return g


def make_builder(tmp_path=None, model=None, settings=None, design=None, gds=None, run=False, paths=None):
    """A Builder with a small valid job (and its GDS summary already set,
    as build() does after write_gds). Returns (builder, log lines)."""
    from backend.services.ansys_build import Builder

    logs: list[str] = []
    results = str(tmp_path) if tmp_path is not None else '.'
    job = {
        'design': design or {'units': 'mm', 'bounds': CHIP, 'chips': [{'name': 'main', 'bounds': CHIP}]},
        'settings': {'model': model or default_model(), **(settings or {})},
        'paths': {'gds': GDS, 'results_dir': results, 'aedt': str(Path(results) / 'project.aedt'), **(paths or {})},
        'run': run,
    }
    b = Builder(job, logs.append)
    b.gds = gds if gds is not None else default_gds()
    return b, logs


def world_with_metal(world: World | None = None, layer=1, rects=(PAD, GROUND), path=GDS) -> World:
    """A World whose design GDS holds `rects` on `layer`."""
    world = world or World()
    world.gds[(path, layer)] = list(rects)
    return world


def design_settings(key: str, **over) -> dict:
    """Minimal valid settings for one design tab (simSchema.js field names)."""
    common = {'enabled': True, 'setup_name': 'Setup1', 'max_passes': 10, 'min_passes': 1, 'min_converged': 1,
              'percent_refinement': 30}
    s = {
        'eigenmode': {'design_name': 'HFSS_Eigen', 'min_freq': 2, 'n_modes': 3, 'max_delta_freq': 1,
                      'basis_order': 1},
        'drivenmodal': {'design_name': 'HFSS_Driven', 'solution_freq': 5, 'max_delta_s': 0.02, 'basis_order': 1,
                        'sweeps': [{'name': 'Sweep1', 'sweep_type': 'Interpolating', 'start': 4, 'stop': 8,
                                    'points': 401, 'save_fields': True}]},
        'driventerminal': {'design_name': 'HFSS_Terminal', 'solution_freq': 5, 'max_delta_s': 0.02, 'basis_order': 1,
                           'sweeps': [{'name': 'Sweep1', 'sweep_type': 'Interpolating', 'start': 4, 'stop': 8,
                                       'points': 401, 'save_fields': True}]},
        'q3d': {'design_name': 'Q3D', 'adaptive_freq': 5, 'percent_error': 0.5, 'solve_cg': True},
        'q2d': {'design_name': 'Q2D', 'adaptive_freq': 5, 'percent_error': 1, 'solve_cg': True},
        'maxwell': {'design_name': 'Maxwell', 'solution_type': 'Magnetostatic', 'percent_error': 1},
    }[key]
    return {**common, **s, **over}
