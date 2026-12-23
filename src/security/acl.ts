import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";

export interface AclReport {
  status:"warning"|"unknown"|"no-unexpected-allow"
  reason:string
  inherited?:boolean
  unexpected?:number
}
const unknown=(reason:string):AclReport=>({status:"unknown",reason})

// Only numeric counts and booleans leave the process. Do not resolve SIDs via
// account names (domain lookup), load profiles, or interpolate a state path.
const query = [
  '$ErrorActionPreference = "Stop"',
  '$sections = [Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner',
  '$acl = [IO.Directory]::GetAccessControl($env:DOVETAIL_ACL_HOME,$sections)',
  '$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)',
  '$allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,"S-1-5-18","S-1-5-32-544")',
  '$other = 0',
  '$unsupported = 0',
  '$inherited = 0',
  'foreach($ace in $raw.DiscretionaryAcl){',
  ' if($ace.IsInherited){ $inherited=1 }',
  ' if($ace.AceType -eq [Security.AccessControl.AceType]::AccessAllowed){',
  '   if($allowed -notcontains $ace.SecurityIdentifier.Value){ $other++ }',
  ' }elseif($ace.AceType -ne [Security.AccessControl.AceType]::AccessDenied){ $unsupported++ }',
  '}',
  '[Console]::WriteLine(("{0} {1} {2} {3} {4}" -f $other,$inherited,$unsupported,[int]($null -eq $raw.DiscretionaryAcl),[int]($allowed -notcontains $raw.Owner.Value)))',
].join("\n")

export function parseAclCounts(text:string):AclReport {
  const match=/^(\d+) ([01]) (\d+) ([01]) ([01])$/.exec(text.trim())
  if(!match)return unknown("Unexpected Windows ACL diagnostic output")
  const [,other,inherit,unsupported,missing,owner]=match
  const facts={unexpected:Number(other),inherited:inherit==="1"}
  if(missing==="1")return {status:"warning",reason:"Missing discretionary ACL on the state directory"}
  if(facts.unexpected||owner==="1")return {...facts,status:"warning",reason:owner==="1"?"Unexpected state directory owner. Review Windows permissions.":"Additional allowed principals on the state directory. Review Windows permissions."}
  if(Number(unsupported))return {...facts,...unknown("Unsupported Windows access control entries")}
  return {...facts,status:"no-unexpected-allow",reason:"Directory ACL only. Effective permissions and child files not evaluated."}
}

export async function inspectStateAcl(home:string):Promise<AclReport>{
  if(process.platform!=="win32")return unknown("Windows ACL inspection is not available on this platform")
  const root=process.env.SystemRoot
  if(!root||!(/^[a-z]:\\[^<>:"|?*\x00-\x1f]+$/i.test(root))||!/^[a-z]:\\[^<>:"|?*\x00-\x1f]+$/i.test(home))return unknown("Local absolute Windows paths required")
  try {
    const system=join(root,"System32")
    const exe=join(system,"WindowsPowerShell","v1.0","powershell.exe")
    if(relative(realpathSync.native(exe),exe)!==""||relative(realpathSync.native(home),home)!==""||!lstatSync(home).isDirectory())return unknown("Unsupported directory or PowerShell executable")
    const {stdout,stderr}=await promisify(execFile)(exe,["-NoLogo","-NoProfile","-NonInteractive","-Command",query],{
      shell:false,windowsHide:true,cwd:system,timeout:10000,maxBuffer:8192,
      env:{SystemRoot:root,WINDIR:root,PATH:system,DOVETAIL_ACL_HOME:home}
    })
    if(stderr.trim())return unknown("Windows ACL diagnostic reported an error")
    return parseAclCounts(stdout)
  } catch {
    return unknown("Unable to read state directory ACL with Windows PowerShell")
  }
}
