import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";

export interface AclReport {
  status: "warning" | "unknown" | "no-unexpected-allow";
  reason: string;
  inherited?: boolean;
  unexpected?: number;
}
const unknown = (reason: string): AclReport => ({ status: "unknown", reason });

// Only numeric counts and booleans leave the process. Do not resolve SIDs via
// account names (domain lookup), load profiles, or interpolate a state path.
const query = [
  '$ErrorActionPreference = "Stop"',
  "$sections = [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner",
  "$acl = [IO.Directory]::GetAccessControl($env:DOVETAIL_ACL_HOME,$sections)",
  "$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)",
  '$allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,"S-1-5-18","S-1-5-32-544")',
  "$other = 0",
  "$unsupported = 0",
  "$inherited = 0",
  "foreach($ace in $raw.DiscretionaryAcl){",
  " if($ace.IsInherited){ $inherited=1 }",
  " if($ace.AceType -eq [Security.AccessControl.AceType]::AccessAllowed){",
  "   if($allowed -notcontains $ace.SecurityIdentifier.Value){ $other++ }",
  " }elseif($ace.AceType -ne [Security.AccessControl.AceType]::AccessDenied){ $unsupported++ }",
  "}",
  '[Console]::WriteLine(("{0} {1} {2} {3} {4}" -f $other,$inherited,$unsupported,[int]($null -eq $raw.DiscretionaryAcl),[int]($allowed -notcontains $raw.Owner.Value)))',
].join("\n");

export function parseAclCounts(text: string): AclReport {
  const match = /^(\d+) ([01]) (\d+) ([01]) ([01])$/.exec(text.trim());
  if (!match) return unknown("Unexpected Windows ACL diagnostic output");
  const [, other, inherit, unsupported, missing, owner] = match;
  const facts = { unexpected: Number(other), inherited: inherit === "1" };
  if (missing === "1")
    return {
      status: "warning",
      reason: "Missing discretionary ACL on the state directory",
    };
  if (facts.unexpected || owner === "1")
    return {
      ...facts,
      status: "warning",
      reason:
        owner === "1"
          ? "Unexpected state directory owner. Review Windows permissions."
          : "Additional allowed principals on the state directory. Review Windows permissions.",
    };
  if (Number(unsupported))
    return {
      ...facts,
      ...unknown("Unsupported Windows access control entries"),
    };
  return {
    ...facts,
    status: "no-unexpected-allow",
    reason:
      "Directory ACL only. Effective permissions and child files not evaluated.",
  };
}

export async function inspectStateAcl(home: string): Promise<AclReport> {
  if (process.platform !== "win32")
    return unknown("Windows ACL inspection is not available on this platform");
  const root = process.env.SystemRoot;
  if (
    !root ||
    !/^[a-z]:\\[^<>:"|?*\x00-\x1f]+$/i.test(root) ||
    !/^[a-z]:\\[^<>:"|?*\x00-\x1f]+$/i.test(home)
  )
    return unknown("Local absolute Windows paths required");
  try {
    const system = join(root, "System32");
    const exe = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
    if (
      relative(realpathSync.native(exe), exe) !== "" ||
      relative(realpathSync.native(home), home) !== "" ||
      !lstatSync(home).isDirectory()
    )
      return unknown("Unsupported directory or PowerShell executable");
    const { stdout, stderr } = await promisify(execFile)(
      exe,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query],
      {
        shell: false,
        windowsHide: true,
        cwd: system,
        timeout: 10000,
        maxBuffer: 8192,
        env: {
          SystemRoot: root,
          WINDIR: root,
          PATH: system,
          DOVETAIL_ACL_HOME: home,
        },
      },
    );
    if (stderr.trim())
      return unknown("Windows ACL diagnostic reported an error");
    return parseAclCounts(stdout);
  } catch {
    return unknown(
      "Unable to read state directory ACL with Windows PowerShell",
    );
  }
}

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, resolve, basename } from "node:path";

// Never change the ACL of an existing destination. The private sibling has a
// protected ACL at creation, then Directory.Move atomically rejects collisions.
const createPrivate = [
  '$ErrorActionPreference = "Stop"',
  "$dest = $env:DOVETAIL_ACL_HOME",
  '$stage = [IO.Path]::Combine([IO.Path]::GetDirectoryName($dest),(".dovetail-private-"+[guid]::NewGuid().ToString("N")))',
  "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
  '$flags = [Security.AccessControl.InheritanceFlags]"ContainerInherit,ObjectInherit"',
  "$rights = [Security.AccessControl.FileSystemRights]::FullControl",
  "$access = [Security.AccessControl.AccessControlType]::Allow",
  "$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,$rights,$flags,[Security.AccessControl.PropagationFlags]::None,$access)",
  "$acl = [Security.AccessControl.DirectorySecurity]::new()",
  "$acl.SetOwner($sid)",
  "$acl.SetAccessRuleProtection($true,$false)",
  "$acl.AddAccessRule($rule)",
  "$folder = [IO.DirectoryInfo]::new($stage)",
  'if($folder.Exists){throw "staging collision"}',
  "$folder.Create($acl)",
  "$folder.Refresh()",
  'if($folder.Attributes -band [IO.FileAttributes]::ReparsePoint){throw "link"}',
  "$read = $folder.GetAccessControl()",
  "$rules = $read.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])",
  'if(!$read.AreAccessRulesProtected -or $read.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1){throw "unsafe ACL"}',
  "$ace = $rules[0]",
  'if($ace.IsInherited -or $ace.IdentityReference.Value -ne $sid.Value -or $ace.FileSystemRights -ne $rights -or $ace.InheritanceFlags -ne $flags -or $ace.PropagationFlags -ne 0 -or $ace.AccessControlType -ne $access){throw "wrong ACL"}',
  "[IO.Directory]::Move($stage,$dest)",
  '[Console]::WriteLine("created")',
].join("\n");

export function createPrivateStateDir(home: string): void {
  if (!isAbsolute(home) || resolve(home) !== home)
    throw Error("Expected an absolute canonical state path");
  if (process.platform !== "win32") {
    mkdirSync(home, { mode: 0o700 });
    return;
  }
  const root = process.env.SystemRoot;
  const local = /^[a-z]:\\[^<>:"|?*\x00-\x1f]+$/i;
  if (
    !root ||
    !local.test(root) ||
    !local.test(home) ||
    /[. ]$/.test(home) ||
    /^(con|nul|prn|aux|com\d|lpt\d)(\.|$)/i.test(basename(home))
  )
    throw Error("Expected a local Windows state directory");
  const parent = dirname(home);
  if (
    relative(realpathSync.native(parent), parent) !== "" ||
    !lstatSync(parent).isDirectory()
  )
    throw Error("Expected canonical state parent");
  if (lstatSync(home, { throwIfNoEntry: false }))
    throw Error("State destination already exists");
  const system = join(root, "System32");
  const exe = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  if (relative(realpathSync.native(exe), exe) !== "")
    throw Error("Unexpected Windows PowerShell executable");
  try {
    const output = execFileSync(
      exe,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", createPrivate],
      {
        cwd: system,
        windowsHide: true,
        shell: false,
        timeout: 15000,
        maxBuffer: 8192,
        encoding: "utf8",
        env: {
          SystemRoot: root,
          WINDIR: root,
          PATH: system,
          DOVETAIL_ACL_HOME: home,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (
      output.trim() !== "created" ||
      relative(realpathSync.native(home), home) !== "" ||
      !lstatSync(home).isDirectory()
    )
      throw Error();
  } catch {
    throw Error(
      "Cannot create verified private Dovetail state directory. Check NTFS permissions and Windows PowerShell.",
    );
  }
}
