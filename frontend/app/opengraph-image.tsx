import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';

export const alt = 'UseAgent - one interface for every coding agent';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

// The image on every shared link's preview card, drawn at build time from the
// app icon on the manifest's background color.
export default async function OpenGraphImage() {
  const icon = await readFile(join(process.cwd(), 'app/icon.svg'));
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#0d1117',
        color: '#f0f6fc',
      }}
    >
      <img src={`data:image/svg+xml;base64,${icon.toString('base64')}`} width={168} height={168} alt='' />
      <div style={{ marginTop: 40, fontSize: 96, letterSpacing: -2 }}>UseAgent</div>
      {/* One unbreakable run: the image renderer mis-measures kerned words like
          "interface" and leaves a gap after them; joined, the slack falls after
          the last word instead. */}
      <div style={{ marginTop: 16, fontSize: 40, color: '#9198a1' }}>
        {'One interface for every coding agent'.replaceAll(' ', '\u00a0')}
      </div>
    </div>,
    size,
  );
}
