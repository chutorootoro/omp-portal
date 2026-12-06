import assert from "node:assert/strict";
import test from "node:test";

const {
  ATTACHMENT_ACCEPT,
  buildAttachedFileBlock,
  composeMessageWithAttachedFiles,
  getAttachmentKind,
  isValidAttachmentName,
  selectAttachmentFiles,
} = await import("./chat-attachments.ts");

test("classifies safe attachments and rejects executable or archive formats", () => {
  assert.equal(getAttachmentKind("photo.PNG"), "image");
  assert.equal(getAttachmentKind("report.pdf"), "document");
  assert.equal(getAttachmentKind("sheet.xlsx"), "document");
  assert.equal(getAttachmentKind("notes.md"), "text");
  assert.equal(getAttachmentKind("data.jsonl"), "text");

  for (const name of ["setup.exe", "run.bat", "deploy.sh", "tool.ps1", "lib.dll", "bundle.zip", "noext", "photo.png.sh"]) {
    assert.equal(getAttachmentKind(name), null, name);
  }
});

test("accepts basenames only and keeps the picker away from scripts", () => {
  assert.equal(isValidAttachmentName("notes.txt"), true);
  assert.equal(isValidAttachmentName("../notes.txt"), false);
  assert.equal(isValidAttachmentName("dir/notes.txt"), false);
  assert.equal(isValidAttachmentName("run.sh"), false);
  assert.match(ATTACHMENT_ACCEPT, /\.pdf/);
  assert.doesNotMatch(ATTACHMENT_ACCEPT, /\.exe/);
  assert.doesNotMatch(ATTACHMENT_ACCEPT, /\.sh/);
});

test("drops unsafe, oversized, and over-limit files before upload", () => {
  const ok = new File(["notes"], "notes.txt");
  const sh = new File(["rm -rf /"], "run.sh");
  const huge = new File([new Uint8Array(6 * 1024 * 1024)], "big.txt");
  const other = new File(["hi"], "readme.md");

  const result = selectAttachmentFiles([ok, sh, huge, other], 1);
  assert.deepEqual(result.accepted.map((file) => file.name), ["notes.txt"]);
  assert.match(result.rejected[0], /Unsupported file type: run.sh/);
  assert.ok(result.rejected.some((message) => /big\.txt is larger/.test(message)));
  assert.ok(result.rejected.some((message) => /at most 10 attachments/.test(message)));
});

test("wraps attached files in omp's file prompt block", () => {
  assert.equal(
    buildAttachedFileBlock('a"b.txt', "hello"),
    '<file name="a_b.txt">\nhello\n</file>',
  );
  assert.equal(
    composeMessageWithAttachedFiles("summarize", [{ name: "notes.txt", text: "body" }]),
    "summarize\n\n<file name=\"notes.txt\">\nbody\n</file>",
  );
  assert.equal(
    composeMessageWithAttachedFiles("", [{ name: "notes.txt", text: "body" }]),
    "<file name=\"notes.txt\">\nbody\n</file>",
  );
});
