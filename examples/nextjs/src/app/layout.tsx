import type { ReactNode } from 'react';

export const metadata = { title: 'Fictional hotel' };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ font: '16px/1.5 system-ui', margin: '3rem auto', maxWidth: '40rem', padding: '0 1rem' }}>{children}</body>
    </html>
  );
}
