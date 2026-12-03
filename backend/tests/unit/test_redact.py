"""Credential redaction for text that leaves the computer (services/redact.py)."""
import pytest

from backend.services import redact


@pytest.mark.parametrize('secret', [
    'ghp_' + 'A1' * 18,
    'github_pat_' + 'b2_' * 15,
    'sk-ant-api03-' + 'x' * 30,
    'sk-proj-' + 'y' * 30,
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    'AIza' + 'z' * 35,
    'xoxb-1234567890-abcdef',
    'hf_' + 'q' * 34,
])
def test_known_token_shapes_are_replaced(secret):
    out, n = redact.text(f'before {secret} after')
    assert out == 'before [REDACTED] after' and n == 1


def test_authorization_headers_keep_the_scheme_and_lose_the_value():
    out, n = redact.text('Authorization: Bearer abc.def.ghi\nauthorization = basic dXNlcjpwYXNz')
    assert 'abc.def.ghi' not in out and 'dXNlcjpwYXNz' not in out and n == 2
    assert out.startswith('Authorization: Bearer [REDACTED]')


def test_private_key_blocks_are_removed_whole():
    key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA\n-----END OPENSSH PRIVATE KEY-----'
    out, n = redact.text(f'key:\n{key}\nend')
    assert out == 'key:\n[REDACTED]\nend' and n == 1


def test_a_key_cut_off_before_its_end_line_is_removed_to_the_end():
    out, _ = redact.text('x\n-----BEGIN RSA PRIVATE KEY-----\nMIIE...')
    assert out == 'x\n[REDACTED]'


def test_values_of_secret_names_are_replaced_and_other_names_are_not():
    out, n = redact.text('API_KEY=abcd1234\n"password": "hunter22"\ndb.token: zzzz9999\nmode = fast\nport: 8080')
    assert out == 'API_KEY=[REDACTED]\n"password": "[REDACTED]"\ndb.token: [REDACTED]\nmode = fast\nport: 8080'
    assert n == 3


def test_known_values_are_replaced_wherever_they_appear():
    out, n = redact.text('ssh user@host -p s3cr3t-value! twice: s3cr3t-value!', ['s3cr3t-value!'])
    assert out == 'ssh user@host -p [REDACTED] twice: [REDACTED]' and n == 2


def test_known_secrets_come_from_secret_named_variables_and_extras(monkeypatch):
    env = {'MY_API_TOKEN': 'long-enough-1', 'HOME': '/home/ann-the-user', 'DB_PASSWORD': 'short'}
    monkeypatch.setattr('backend.services.assistant.secrets_store.keys', lambda: [])
    found = redact.known_secrets(['the-report-token', None, ''], environ=env)
    assert found == ['the-report-token', 'long-enough-1']  # longest first; short and non-secret values left out


def test_known_secrets_include_the_assistant_store(monkeypatch):
    from backend.services.assistant import secrets_store
    monkeypatch.setattr(secrets_store, 'keys', lambda: ['acct'])
    monkeypatch.setattr(secrets_store, 'get', lambda key: {'acct': 'stored-value-99'}.get(key))
    assert redact.known_secrets(environ={}) == ['stored-value-99']


def test_files_are_cleaned_in_place_only_when_they_are_text(tmp_path):
    log = tmp_path / 'run.log'
    log.write_text('token = abcdefgh\nok\n', encoding='utf-8')
    assert redact.file(log) == 1 and log.read_text(encoding='utf-8') == 'token = [REDACTED]\nok\n'
    slurm = tmp_path / 'slurm-123'
    slurm.write_text('Authorization: Bearer xyz', encoding='utf-8')
    assert redact.file(slurm) == 1
    binary = tmp_path / 'mesh.bin'
    binary.write_bytes(b'token = abcdefgh')
    assert redact.file(binary) == 0 and binary.read_bytes() == b'token = abcdefgh'
    bad = tmp_path / 'bad.txt'
    bad.write_bytes(b'\xff\xfe token = abcdefgh')
    assert redact.file(bad) == 0
    clean = tmp_path / 'clean.txt'
    clean.write_text('nothing here', encoding='utf-8')
    before = clean.stat().st_mtime_ns
    assert redact.file(clean) == 0 and clean.stat().st_mtime_ns == before  # not rewritten


def test_a_text_file_over_the_limit_is_left_alone(tmp_path, monkeypatch):
    monkeypatch.setattr(redact, 'MAX_TEXT_BYTES', 10)
    big = tmp_path / 'big.log'
    big.write_text('token = abcdefgh', encoding='utf-8')
    assert redact.file(big) == 0
