"""Close the graphical AEDT a build left open (helper for aedt_support).

    python _close_build_aedt.py <pid> <out.json> <project> [design ...]

Connects to that AEDT process by its own gRPC port (never "the first session
found", which could be the user's), reads each design's message list, then
closes the projects and quits it. Writes {"messages": {design: [...]}} or
{"error": ...} to <out.json>. Run in its own process so a hung AEDT can be
timed out and killed by the caller.
"""
import json
import sys


def main() -> int:
    pid, out, project, designs = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4:]
    data: dict = {}
    desktop = None
    try:
        from ansys.aedt.core import Desktop
        from ansys.aedt.core.generic.general_methods import active_sessions

        port = active_sessions().get(pid)
        if port is None or port < 0:
            raise RuntimeError(f'AEDT pid {pid} has no gRPC port')
        for attempt in (1, 2):
            try:
                desktop = Desktop(version=None, non_graphical=False, new_desktop=False, close_on_exit=True,
                                  port=port)
                break
            except TypeError as exc:  # pyaedt first-launch quirk
                if attempt == 2 or 'should return None' not in str(exc):
                    raise
        if desktop.aedt_process_id != pid:
            raise RuntimeError(f'connected to AEDT pid {desktop.aedt_process_id}, not {pid}')
        data['messages'] = {d: [str(m) for m in (desktop.odesktop.GetMessages(project, d, 0) or [])]
                            for d in designs}
    except BaseException as exc:  # noqa: BLE001 - report, the caller kills the process anyway
        data['error'] = f'{type(exc).__name__}: {exc}'
    finally:
        if desktop is not None:
            try:
                desktop.release_desktop(close_projects=True, close_on_exit=True)
            except BaseException as exc:  # noqa: BLE001
                data['release_error'] = f'{type(exc).__name__}: {exc}'
        with open(out, 'w', encoding='utf-8') as fh:
            json.dump(data, fh)
    return 0


if __name__ == '__main__':
    sys.exit(main())
