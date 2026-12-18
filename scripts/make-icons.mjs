// Renders static/icons/icon.svg to the PNG sizes Chrome wants.
import sharp from 'sharp';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const icons = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../static/icons');
const svg = await readFile(path.join(icons, 'icon.svg'));

for (const size of [16, 32, 48, 128]) {
  await sharp(svg, { density: 384 }).resize(size, size).png().toFile(path.join(icons, `icon${size}.png`));
  console.log(`icon${size}.png`);
}
