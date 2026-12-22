import '@fontsource-variable/fraunces';
import '@fontsource-variable/fraunces/wght-italic.css';
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import './globals.css';
import type { Metadata, Viewport } from 'next';
import { startSelfPing } from '@/lib/inbound/selfPing';
import { AuthProvider } from '@/lib/auth/AuthProvider';
import { themeInitScript } from '@/lib/useTheme';

if (typeof window === 'undefined') {
  startSelfPing();
}

export const metadata: Metadata = {
  title: 'SONY — Content Calendar',
  description: 'Production calendar for SONY social. Email in, calendar out.',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'SONY Calendar'
  },
  formatDetection: { telephone: false }
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#F6F7F9' },
    { media: '(prefers-color-scheme: dark)', color: '#0F1115' }
  ]
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* No-flash theme init — runs before paint */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="text-ink antialiased">
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}