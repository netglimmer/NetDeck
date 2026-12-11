'use strict';

const fs = require('node:fs');
const ResEdit = require(process.env.RESEDIT_MODULE || 'resedit');

const exe = ResEdit.NtExecutable.from(fs.readFileSync(process.argv[2]), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);
const [vi] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
const strings = vi.getStringValues({ lang: 1033, codepage: 1200 });
console.log(JSON.stringify({
  ProductName: strings.ProductName,
  OriginalFilename: strings.OriginalFilename,
  FileDescription: strings.FileDescription,
  CompanyName: strings.CompanyName
}));
