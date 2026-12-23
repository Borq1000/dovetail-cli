import { execFile } from "node:child_process";
import { join } from "node:path";

const readPng = async (signal: AbortSignal) => {
  if (process.platform !== "win32")
    throw Error("Clipboard image import requires Windows");
  // Input is fixed, user text and clipboard bytes never enter argv.
  const script = `
 $ErrorActionPreference='Stop'
 Add-Type -AssemblyName System.Windows.Forms
 Add-Type -AssemblyName System.Drawing
 $image=[Windows.Forms.Clipboard]::GetImage()
 if ($null -eq $image) { exit 2 }
 try {
   if ($image.Width -gt 4096 -or $image.Height -gt 4096) {exit 3}
   $stream=[IO.MemoryStream]::new()
   try {
    $image.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
    if($stream.Length -gt 2097152){exit 3}
    [Console]::Write([Convert]::ToBase64String($stream.ToArray()))
   } finally { $stream.Dispose() }
 } finally { $image.Dispose() }
 `;
  return new Promise<string>((resolve, reject) => {
    execFile(
      join(
        process.env.SystemRoot!,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      {
        signal,
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 3 * 1024 * 1024,
        env: {
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          USERPROFILE: process.env.USERPROFILE,
          LOCALAPPDATA: process.env.LOCALAPPDATA,
        },
      },
      (error, text) => {
        if (!error) resolve(text);
        else
          reject(
            Error(
              error.code === 3
                ? "Clipboard image exceeds 2 MiB or 4096 px"
                : "Cannot read a clipboard image",
            ),
          );
      },
    );
  });
};
export async function clipboardImage(
  signal: AbortSignal,
  approve: () => Promise<boolean>,
  check: () => void,
  load = readPng,
) {
  signal.throwIfAborted();
  check();
  if (!(await approve())) throw Error("Clipboard access denied");
  signal.throwIfAborted();
  check();
  const data = await load(signal);
  signal.throwIfAborted();
  check();
  const bytes = Buffer.from(data, "base64");
  if (
    bytes.length > 2 * 1024 * 1024 ||
    bytes.length < 33 ||
    bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
    bytes.toString("ascii", 12, 16) !== "IHDR" ||
    bytes.toString("base64") !== data
  )
    throw Error("Invalid PNG in clipboard");
  if (
    [bytes.readUInt32BE(16), bytes.readUInt32BE(20)].some((n) => !n || n > 4096)
  )
    throw Error("Clipboard image exceeds size limit");
  return { mimeType: "image/png", data };
}
