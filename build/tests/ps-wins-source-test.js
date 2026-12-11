'use strict';
/* Static guard for the WINS / NetBIOS read path in system.ps1.

   Both values live in NetBT's per-interface key, and Win32_NetworkAdapterConfiguration is
   only a fallback view. Two host-only failures are easy to reintroduce by accident:

   - Get-CimInstance -Property on this WMI-era class returns zero rows on Server 2019 (the
     error is swallowed by SilentlyContinue), which silently blanks WINS and NetBIOS in the
     UI while writes still succeed.
   - The NetBT key name wraps the GUID in braces and the static WINS list is the MULTI_SZ
     value NameServerList; a brace-less path or the NameServer name reads nothing. */

const fs = require('fs');
const path = require('path');

const ROOT = process.env.IPOP_APP_DIR || require('node:path').resolve(__dirname, '../../netdeck');
const source = fs.readFileSync(path.join(ROOT, 'desktop/ps/system.ps1'), 'utf8');

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : '  → ' + detail));
}

const cfgStart = source.indexOf('$cfgByIf = @{}');
const cfgEnd = source.indexOf('$counterByIf =', cfgStart);
record('snapshot builds the CIM config map', cfgStart > 0 && cfgEnd > cfgStart,
  cfgStart > 0 ? 'range=' + cfgStart + '..' + cfgEnd : 'marker not found');
const cfgBlock = cfgStart > 0 && cfgEnd > cfgStart ? source.slice(cfgStart, cfgEnd) : '';

record('config map query is not narrowed with -Property',
  !/Property/.test(cfgBlock) && !/-Property/.test(cfgBlock),
  '-Property returns zero rows for Win32_NetworkAdapterConfiguration on Server 2019');
record('config map query targets Win32_NetworkAdapterConfiguration',
  /Win32_NetworkAdapterConfiguration/.test(cfgBlock));
record('config map query narrows to one interface when asked to',
  /\$cfgQuery\['Filter'\] = 'InterfaceIndex=' \+ \$target/.test(cfgBlock));

const nbStart = source.indexOf('$nbGuid = ');
const nbEnd = source.indexOf('$netbiosText = ', nbStart);
record('per-interface NetBIOS/WINS read block found', nbStart > 0 && nbEnd > nbStart);
const nbBlock = nbStart > 0 && nbEnd > nbStart ? source.slice(nbStart, nbEnd) : '';

record('NetBT key path wraps the GUID in braces',
  /NetBT\\Parameters\\Interfaces\\Tcpip_\{' \+ \$nbGuid \+ '\}'/.test(nbBlock),
  'brace-less paths never exist, so writes look like they were lost');
record('static WINS is read from the NetBT NameServerList value',
  /\$nbReg\.NameServerList/.test(nbBlock));
record('WINS falls back to the CIM projection only when NetBT has no static list',
  /-not \$nbHasStatic -and \$cfg/.test(nbBlock));
record('NetBIOS mode is read from CIM with the NetBT registry as fallback',
  /\$cfg\.TcpipNetbiosOptions/.test(nbBlock) && /\$nbReg\.NetbiosOptions/.test(nbBlock));

record('snapshot emits winsServers', /winsServers\s*=/.test(source));
record('wins write still goes through SetWINSServer',
  /MethodName SetWINSServer/.test(source));
record('netbios write still goes through SetTcpipNetbios',
  /MethodName SetTcpipNetbios/.test(source));

console.log('\nWINS_SOURCE_RESULTS total=' + total + ' failed=' + failed);
process.exit(failed === 0 ? 0 : 1);
