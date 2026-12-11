'use strict';

/* Brand the Electron runtime for NetDeck using pure-JS PE resource editing. */

const fs = require('node:fs');
const ResEdit = require(process.env.RESEDIT_MODULE || 'resedit');

const input = process.argv[2];
const output = process.argv[3];
const icoPath = process.argv[4];
const version = String(process.argv[5] || '1.0.0').replace(/[^0-9.]/g, '');
const nums = version.split('.').map(n => parseInt(n, 10) || 0);
if (!input || !output || !icoPath) {
  console.error('usage: patch_exe.js <input.exe> <output.exe> <icon.ico> [version]');
  process.exit(2);
}

const exe = ResEdit.NtExecutable.from(fs.readFileSync(input), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);
const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
if (!groups.length) throw new Error('no icon group found in runtime executable');
for (const group of groups) {
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    group.id,
    group.lang,
    iconFile.icons.map(item => item.data)
  );
}

const versions = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
if (!versions.length) throw new Error('no version resource found in runtime executable');
for (const vi of versions) {
  vi.setFileVersion(nums[0], nums[1], nums[2], nums[3] || 0, 1033);
  vi.setProductVersion(nums[0], nums[1], nums[2], nums[3] || 0, 1033);
  const current = vi.getStringValues({ lang: 1033, codepage: 1200 });
  const strings = {
    CompanyName: 'NetDeck',
    FileDescription: 'NetDeck - Modern Network Engineering Suite',
    FileVersion: version + '.0',
    InternalName: 'NetDeck',
    LegalCopyright: 'NetDeck. IPOP trademark belongs to its respective owner.',
    OriginalFilename: 'NetDeck.exe',
    ProductName: 'NetDeck',
    ProductVersion: version + '.0',
    Comments: 'Windows network engineering workspace (IP Helper / Npcap / ssh2).'
  };
  if (current && 'SquirrelAwareVersion' in current) strings.SquirrelAwareVersion = '1';
  vi.setStringValues({ lang: 1033, codepage: 1200 }, strings);
  vi.outputToResourceEntries(res.entries);
}

res.outputResource(exe);
fs.writeFileSync(output, Buffer.from(exe.generate()));
console.log('patched', output, fs.statSync(output).size, 'bytes');
