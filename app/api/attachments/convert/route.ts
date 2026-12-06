import { NextResponse } from "next/server";
import { convertBufferWithMarkit } from "@oh-my-pi/pi-coding-agent/utils/markit";
import { isApiRequestAllowed } from "@/lib/request-security";
import {
  MAX_ATTACHED_FILE_BYTES,
  MAX_ATTACHED_FILES,
  MAX_ATTACHED_TOTAL_BYTES,
  getAttachmentExt,
  getAttachmentKind,
  isValidAttachmentName,
} from "@/lib/chat-attachments";
import { parseFormDataWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";

// Multipart boundaries and headers are not file bytes, but must be bounded too.
const MAX_REQUEST_BYTES = MAX_ATTACHED_TOTAL_BYTES + 1024 * 1024;
const CONVERSION_TIMEOUT_MS = 30_000;
// Bounds converted markdown too: a small compressed document can expand a lot.
const MAX_CONVERTED_TEXT_CHARS = MAX_ATTACHED_FILE_BYTES;

interface ConvertedFile {
  name: string;
  text: string;
}

/**
 * POST /api/attachments/convert
 *
 * Turns non-image chat attachments into prompt text. Images keep the browser's
 * native base64 path; this route exists for documents (markit) and plain text.
 */
export async function POST(request: Request) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  let formData: FormData;
  try {
    formData = await parseFormDataWithinLimit(request, MAX_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: "Attachments must total 20MB or less" }, { status: 413 });
    }
    return NextResponse.json({ error: "Invalid multipart request" }, { status: 400 });
  }

  const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string");
  if (files.length === 0) {
    return NextResponse.json({ error: "No files selected" }, { status: 400 });
  }
  if (files.length > MAX_ATTACHED_FILES) {
    return NextResponse.json(
      { error: `A message can include at most ${MAX_ATTACHED_FILES} attachments` },
      { status: 400 },
    );
  }

  let totalBytes = 0;
  for (const file of files) {
    if (!isValidAttachmentName(file.name)) {
      return NextResponse.json({ error: `Unsupported or unsafe file: ${file.name}` }, { status: 415 });
    }
    const kind = getAttachmentKind(file.name);
    if (kind !== "document" && kind !== "text") {
      return NextResponse.json({ error: `Unsupported file type: ${file.name}` }, { status: 415 });
    }
    if (file.size > MAX_ATTACHED_FILE_BYTES) {
      return NextResponse.json(
        { error: `${file.name} is larger than ${MAX_ATTACHED_FILE_BYTES / (1024 * 1024)}MB` },
        { status: 413 },
      );
    }
    totalBytes += file.size;
  }
  if (totalBytes > MAX_ATTACHED_TOTAL_BYTES) {
    return NextResponse.json({ error: "Attachments must total 20MB or less" }, { status: 413 });
  }

  const converted: ConvertedFile[] = [];
  for (const file of files) {
    const kind = getAttachmentKind(file.name);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text: string;
    if (kind === "document") {
      const ext = getAttachmentExt(file.name);
      try {
        const result = await convertBufferWithMarkit(
          bytes,
          `.${ext}`,
          AbortSignal.timeout(CONVERSION_TIMEOUT_MS),
          { useCache: false },
        );
        if (!result.ok) {
          return NextResponse.json(
            { error: `Could not convert ${file.name}: ${result.error ?? "conversion failed"}` },
            { status: 422 },
          );
        }
        text = result.content;
      } catch (error) {
        return NextResponse.json(
          { error: `Could not convert ${file.name}: ${error instanceof Error ? error.message : String(error)}` },
          { status: 422 },
        );
      }
    } else {
      text = new TextDecoder("utf-8").decode(bytes);
    }
    if (text.length > MAX_CONVERTED_TEXT_CHARS) {
      return NextResponse.json(
        { error: `${file.name} expands past the ${MAX_CONVERTED_TEXT_CHARS} character attachment limit` },
        { status: 413 },
      );
    }
    converted.push({ name: file.name, text });
  }

  return NextResponse.json({ files: converted });
}
