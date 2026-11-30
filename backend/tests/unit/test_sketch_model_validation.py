"""Component Builder definitions that are refused before anything is evaluated (services/sketch/model.py normalize) -
the attachment, boolean, repeat and bridge rules test_sketch_model.py does not reach.

normalize() raises a SketchError naming the item when:
- the definition is not an object, a parameter's Metal default is not text, or a coordinate is true / false;
- an attachment has no shapes, pins that are not a list of names, more than MAX_SITES sides, side values that are not
  numbers, an `own` that is not a list, a parameter of its own that does not exist or that another attachment owns too,
  a side value for a parameter that is not its own, or a per-side option that clashes with a parameter;
- an attachment holds another attachment, a repeat without the shape it repeats or a connection without its circles,
  or shares a pin with another attachment;
- a boolean's operands are not lists of shape ids; a repeat repeats a shape drawn after it or another repeat;
- a connection's curve is neither concave nor convex.
"""
import pytest

from backend.services.sketch import model
from backend.services.sketch.model import SketchError
from backend.tests import sketch_cases as cases


def claw(change):
    d = cases.claw_cross()
    change(d, d['shapes'][3])  # the claw attachment, s4
    return d


def attach(**fields):
    return {'id': 's9', 'name': 'more', 'kind': 'attach', 'of': ['s1'], 'pins': [], 'option': 'more_sides',
            'sites': [{'name': 'here', 'on': True}], **fields}


def interdigital(change):
    d = cases.interdigital()
    change(d, d['shapes'])
    return d


@pytest.mark.parametrize('defn, message', [
    ('not a dict', 'A component definition must be an object'),
    (claw(lambda d, a: a.update(of=[])), 'Attachment claws: it needs the shapes it is made of'),
    (claw(lambda d, a: a.update(pins='a')), 'Attachment claws: pins must be a list of pin names'),
    (claw(lambda d, a: a.update(sites=[{'name': f'side{i}'} for i in range(model.MAX_SITES + 1)])),
     f'Attachment claws: at most {model.MAX_SITES} sides'),
    (claw(lambda d, a: a['sites'][1].update(values=[40])), 'side north: values must map parameter names to numbers'),
    (claw(lambda d, a: a['sites'][1].update(values={'claw_w': 'wide'})), 'side north: the value of claw_w must be a number'),
    (claw(lambda d, a: a.update(own='claw_w')), 'Attachment claws: own must be a list of parameter names'),
    (claw(lambda d, a: a.update(own=['ghost'])), 'there is no parameter "ghost" to have on each side'),
    (claw(lambda d, a: a['sites'][1].update(values={'arm': 3})), 'side north has a value for arm, which is not one of its own'),
    (claw(lambda d, a: (a.update(own=['claw_w']), d['params'].append({'name': 'claw_w_north', 'value': 1, 'unit': 'um', 'exposed': True}))),
     'the option claw_w_north .* has the name of a parameter or another option'),
    (claw(lambda d, a: d['shapes'].append(attach(of=['s4'], option='more_sides'))), 'Attachment more: claws is an attachment itself'),
    (claw(lambda d, a: d['shapes'].append(attach(of=['s1'], pins=['a']))), 'Attachments claws and more share the pin a'),
    (claw(lambda d, a: (a.update(own=['claw_w']), d['shapes'].append(attach(of=['s2'], own=['claw_w'])))),
     'Attachments claws and more both have claw_w on each side'),
])
def test_attachments_that_do_not_make_sense_are_refused(defn, message):
    with pytest.raises(SketchError, match=message):
        model.normalize(defn)


def test_an_attachment_needs_the_shape_a_repeat_in_it_repeats():
    def change(d, shapes):
        shapes.append(attach(of=['s2']))  # the repeat of finger_a, without finger_a
    with pytest.raises(SketchError, match='Attachment more: the repeat fingers_a needs the shape it repeats in the attachment'):
        model.normalize(interdigital(change))


def test_an_attachment_needs_both_circles_of_a_connection_in_it():
    d = cases.ears()
    d['shapes'].append(attach(of=['s1', 's4']))  # web_l joins s1 and s2; s2 is not in the attachment
    with pytest.raises(SketchError, match='Attachment more: the connection web_l needs both its circles in the attachment'):
        model.normalize(d)


@pytest.mark.parametrize('change, message', [
    (lambda shapes: shapes[1].update(of='s3'), 'Shape fingers_a: it repeats "s3", which is not a shape drawn before it'),
    (lambda shapes: shapes[3].update(of='s2'), 'Shape fingers_b: a repeat repeats a shape, not another repeat'),
])
def test_a_repeat_repeats_a_shape_drawn_before_it(change, message):
    with pytest.raises(SketchError, match=message):
        model.normalize(interdigital(lambda d, shapes: change(shapes)))


def test_a_booleans_operands_are_lists_of_shape_ids():
    d = cases.booleans()
    d['shapes'][2]['a'] = 's1'
    with pytest.raises(SketchError, match='Boolean pocket: a must be a list of shape ids'):
        model.normalize(d)


def test_a_connection_curves_in_or_out():
    d = cases.ears()
    d['shapes'][4]['curve'] = 'wavy'
    with pytest.raises(SketchError, match='Shape web_r: curve must be "concave" or "convex"'):
        model.normalize(d)


def test_a_metal_default_is_text():
    d = cases.rounded_rect()
    d['params'][0]['metal_default'] = 5
    with pytest.raises(SketchError, match='Parameter w: the Metal default must be text such as "cpw_width"'):
        model.normalize(d)


def test_a_coordinate_cannot_be_true_or_false():
    d = cases.rounded_rect()
    d['shapes'][0]['points'][0]['x'] = True
    with pytest.raises(SketchError, match='A number or formula is needed'):
        model.normalize(d)
