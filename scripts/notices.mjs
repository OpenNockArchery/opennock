// Lists the license of every package the built app includes, for people who receive a copy of it.
import {copyFile,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url)),lock=JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
const sections=[];
for(const [path,item] of Object.entries(lock.packages)){
  if(!path||item.dev||item.devOptional||item.optional)continue;
  const name=path.slice(path.lastIndexOf('node_modules/')+13),files=(await readdir(join(root,path))).filter(file=>/^(licen[cs]e|notice|copying)/i.test(file)).sort();
  const texts=await Promise.all(files.map(file=>readFile(join(root,path,file),'utf8'))),author=JSON.parse(await readFile(join(root,path,'package.json'),'utf8')).author;
  const by=typeof author==='string'?author:author?.name;
  sections.push(`${name} ${item.version}\nLicense: ${item.license}\nhttps://www.npmjs.com/package/${name}\n\n${texts.length?texts.map(text=>text.trim()).join('\n\n'):`This package has no license file.${by?' Author: '+by+'.':''}`}`);
}
const line='\n\n'+'-'.repeat(72)+'\n\n';
await mkdir(join(root,'dist/client/licenses'),{recursive:true});
await copyFile(join(root,'LICENSE'),join(root,'dist/client/licenses/agpl-3.0.txt'));
await writeFile(join(root,'dist/client/licenses/third-party.txt'),[`Open Nock is licensed under AGPL-3.0-only. The full text is in agpl-3.0.txt beside this file.
Its source code is at https://github.com/OpenNockArchery/opennock. It includes the packages below, each under its own license.

Font measurements in PDF files come from the Adobe Core 14 AFM files. @pdf-lib/standard-fonts converted them to
compressed JSON. Their notice is in adobe-core-14-afm.html beside this file.
Copyright (c) 1985, 1987, 1989, 1990, 1991, 1992, 1993, 1997 Adobe Systems Incorporated. All Rights Reserved.
Helvetica and Times are trademarks of Linotype-Hell AG and/or its subsidiaries.
ITC Zapf Dingbats is a registered trademark of International Typeface Corporation.`,...sections].join(line)+'\n');
console.log(`Notices for ${sections.length} packages.`);
