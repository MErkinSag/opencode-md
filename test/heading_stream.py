"""Frame-by-frame regression for native heading streaming and scroll anchoring."""
import json
import os
from pathlib import Path


def verify(master, ready, wait, settle, diag, output):
    history_path = Path(str(ready) + ".heading-history.json")

    def history():
        try:
            return json.loads(history_path.read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            return []

    results = []
    for pinned in [True, False]:
        if pinned:
            os.write(master, b"/md-test heading-bottom\r")
        else:
            for _ in range(8):
                os.write(master, b"\x1b[<64;50;20M")
                settle(.03)
        settle()
        history_path.unlink(missing_ok=True)
        os.write(master, b"/md-test heading-stream\r")
        wait(lambda: bool(history()) and history()[-1]["tick"] > 0 and not history()[-1]["streaming"],
             "Heading stream completion")
        settle()
        values = history()
        Path(str(ready) + f".heading-{'bottom' if pinned else 'scrollback'}.json").write_text(json.dumps(values))
        assert len(values) >= 10, "Not enough painted streaming frames"
        initial = values[0]
        assert initial["headings"], initial
        identities = [(h["instance"], h["imageInstance"]) for h in initial["headings"]]
        count = len(identities)
        by_text = {}
        new_ids = {}
        for frame in values:
            assert [(h["instance"], h["imageInstance"]) for h in frame["headings"][:count]] == identities, (
                "Streaming replaced an unchanged heading/image", frame)
            for heading in frame["headings"]:
                host = heading["host"]
                assert host and heading["x"] - host["x"] == -2, ("Heading lost its body-padding exception", frame)
                assert host["x"] + host["width"] - heading["x"] - heading["width"] == -2, (
                    "Heading right edge lost its body-padding exception", frame)
                image = heading.get("image")
                assert image and image["height"] > 1, ("Painted a placeholder heading", frame)
                assert image["y"] >= heading["y"] and image["y"] + image["height"] == heading["y"] + heading["height"], (
                    "Heading image and reserved height disagree", frame)
            for heading in frame["headings"][count:]:
                prefix = heading["text"].split()[0]
                identity = (heading["instance"], heading["imageInstance"])
                assert new_ids.setdefault(prefix, identity) == identity, ("Streamed heading/image was replaced", frame)
                geometry = (heading["height"], heading["image"]["height"], heading["image"]["y"] - heading["y"])
                key = (prefix, heading["text"])
                assert by_text.setdefault(key, geometry) == geometry, ("Unchanged heading moved between frames", frame)
            if not pinned:
                assert frame["y"] == initial["y"] and frame["scroll"]["top"] == initial["scroll"]["top"], (
                    "Streaming moved the user's scrollback position", initial, frame)
        for previous, frame in zip(values, values[1:]):
            assert frame["height"] >= previous["height"], ("Append-only stream collapsed the transcript", previous, frame)
            if frame["length"] == previous["length"]:
                assert frame["height"] == previous["height"], ("Same content changed height across frames", previous, frame)
            if pinned:
                assert frame["scroll"]["top"] >= previous["scroll"]["top"], ("Bottom anchor jumped backwards", previous, frame)
        last = values[-1]
        assert len(last["headings"]) == count + 3, last
        title, subtitle, detail = last["headings"][-3:]
        first_title = next(h for frame in values for h in frame["headings"][count:]
                           if h["text"] == "STREAM_HEADING")
        assert title["image"]["height"] > first_title["image"]["height"], "Long H1 did not wrap"
        assert subtitle["image"]["y"] == subtitle["y"] and detail["image"]["y"] == detail["y"], (
            "Consecutive headings gained extra top padding", last)
        assert subtitle["y"] == title["y"] + title["height"], last
        assert detail["y"] == subtitle["y"] + subtitle["height"], last
        assert not diag()["failure"], diag()
        results.append({"pinned": pinned, "frames": len(values), "headings": len(last["headings"]),
                        "height": [initial["height"], last["height"]]})
        os.write(master, b"/md-test heading-stop\r")
        settle()
    os.write(master, b"/md-test heading-bottom\r")
    settle()
    image = next(node["image"] for node in reversed(diag()["nodes"])
                 if node.get("image", {}).get("text", "").startswith("STREAM_DETAIL"))

    def drag(start, end):
        os.write(master, f"\x1b[<0;{start[0]};{start[1]}M".encode())
        settle(.05)
        for i in range(1, 5):
            x = round(start[0] + (end[0] - start[0]) * i / 4)
            y = round(start[1] + (end[1] - start[1]) * i / 4)
            os.write(master, f"\x1b[<32;{x};{y}M".encode())
            settle(.05)
        os.write(master, f"\x1b[<0;{end[0]};{end[1]}m".encode())
        settle(.2)
        return diag()["selection"]

    start = (image["x"] + 1, image["y"] + 1)
    selected = drag(start, (image["x"] + image["width"] + 1, image["y"] + image["height"]))
    assert selected == image["text"], ("Updated heading selection", selected, image)
    os.write(master, b"\x1b")
    settle()
    end = (image["x"] + 40, image["y"] + image["height"] + 1)
    selected = drag(start, end)
    assert selected.startswith(image["text"]) and "STREAM_AFTER" in selected, selected
    os.write(master, b"\x1b")
    settle()
    assert drag(end, start) == selected, "Reverse selection across the updated heading changed text"
    os.write(master, b"\x1b")
    settle()
    texts = [node["image"]["text"] for node in diag()["nodes"]]
    for off, on in [("/md-test source", "/md-test conceal"), ("/md off", "/md on")]:
        os.write(master, (off + "\r").encode())
        wait(lambda: diag()["headings"] == 0, "Restore native headings")
        os.write(master, (on + "\r").encode())
        wait(lambda: diag()["headings"] == len(texts), "Restore enlarged headings")
        settle()
        assert [node["image"]["text"] for node in diag()["nodes"]] == texts, "Toggle changed streamed heading text"
    settle(6)  # Let the final /md toast expire before measuring idle.
    frames, size = diag()["scans"], len(output)
    settle(.75)
    assert diag()["scans"] == frames and len(output) == size, (
        "Heading streaming did not settle to zero idle output", diag()["scans"] - frames, len(output) - size)
    return {"streams": results, "idleFrames": 0, "idleBytes": 0}
