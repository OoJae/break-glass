// bun qr.mjs <uqr.mjs path> <url> <out.svg>
const [uqrPath, url, out] = process.argv.slice(2);
const { encode } = await import(uqrPath);
const { data, size } = encode(url, { ecc: "M", border: 0 });
let d = "";
for (let y = 0; y < size; y++) {
  let x = 0;
  while (x < size) {
    if (data[y][x]) { let w = 1; while (x + w < size && data[y][x + w]) w++; d += `M${x} ${y}h${w}v1h-${w}z`; x += w; } else x++;
  }
}
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 ${size + 4} ${size + 4}" shape-rendering="crispEdges" role="img" aria-label="QR code for ${url}"><title>QR code: ${url}</title><path fill="#0E0F11" d="${d}"/></svg>\n`;
await Bun.write(out, svg);
console.log(size, svg.length);
