import json
if filename == b"style-baseline.json":
    data = json.loads(value.get_contents_by_identifier(blob_id))
    data["files"] = {k: v for k, v in data.get("files", {}).items() if k.startswith("modules/")}
    blob_id = value.insert_file_with_contents((json.dumps(data, indent=2) + "\n").encode())
return (filename, mode, blob_id)
