import { Suspense } from 'react';
import type { Metadata, Viewport } from 'next';
import { Archivo, Figtree } from 'next/font/google';
import '../scss/main.scss';
import Navbar from '../components/layout/Navbar';
import BottomNav from '../components/layout/BottomNav';
import NavigationTracker from '../components/layout/NavigationTracker';
import { THEME_COLOR } from '../components/layout/themeColor';
import IntentPrefetch from '../components/layout/IntentPrefetch';
import SearchParamsBridge from '../components/layout/SearchParamsBridge';
import Footer from '../components/layout/Footer';
import SearchOverlay, { SearchHotkeys } from '../components/search/SearchOverlay';
import NotificationCenter from '../components/notifications/NotificationCenter';
import Toaster from '../components/notifications/Toaster';
import AutomationEngine from '../components/automations/AutomationEngine';
import PushSync from '../components/automations/PushSync';
import { Analytics } from '@vercel/analytics/next';
import { SITE_URL } from '../lib/site';
import { HOME_DESCRIPTION, HOME_TITLE, SITE_NAME } from '../lib/seo';
import JsonLd from '../components/seo/JsonLd';
import { siteGraph } from '../lib/structuredData';

const archivo = Archivo({
  subsets: ['latin'],
  axes: ['wdth'],
  variable: '--font-archivo',
  display: 'swap',
});

const figtree = Figtree({
  subsets: ['latin'],
  variable: '--font-figtree',
  display: 'swap',
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: HOME_TITLE,
    template: `%s | ${SITE_NAME}`,
  },
  description: HOME_DESCRIPTION,
  applicationName: SITE_NAME,
  manifest: '/manifest.json',
  verification: {
    ...(process.env.GOOGLE_SITE_VERIFICATION ? { google: process.env.GOOGLE_SITE_VERIFICATION } : {}),
    ...(process.env.BING_SITE_VERIFICATION ? { other: { 'msvalidate.01': process.env.BING_SITE_VERIFICATION } } : {}),
  },
  // `apple` is app/apple-icon.tsx's PNG; naming `icons` here overrides the file convention.
  icons: { icon: '/icon.svg', apple: { url: '/apple-icon', type: 'image/png', sizes: '180x180' } },
  openGraph: {
    type: 'website',
    siteName: SITE_NAME,
    locale: 'en_GB',
    title: HOME_TITLE,
    description: HOME_DESCRIPTION,
  },
  twitter: {
    card: 'summary_large_image',
    title: HOME_TITLE,
    description: HOME_DESCRIPTION,
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} ${figtree.variable}`} suppressHydrationWarning>
      <head>
        {/* Theme is set before first paint so there is no flash. Light unless chosen otherwise.
            It also owns the theme-color tag: a React-rendered one could be duplicated at hydration. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){var t='light';try{t=localStorage.getItem('theme')==='dark'?'dark':'light';}catch(e){}document.documentElement.setAttribute('data-theme',t);var m=document.createElement('meta');m.name='theme-color';m.content=t==='dark'?'${THEME_COLOR.dark}':'${THEME_COLOR.light}';document.head.appendChild(m);})();`,
          }}
        />
        {process.env.NODE_ENV === 'development' && (
          // Dev-only: a service worker left by a production run serves stale chunks.
          <script
            dangerouslySetInnerHTML={{
              __html: `if('serviceWorker' in navigator){navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){r.unregister();});});if(window.caches&&caches.keys){caches.keys().then(function(ks){ks.forEach(function(k){caches.delete(k);});});}}`,
            }}
          />
        )}
      </head>
      <body>
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <NavigationTracker />
        <Suspense fallback={null}>
          <SearchParamsBridge />
        </Suspense>
        <IntentPrefetch />
        <SearchHotkeys />
        <div className="app-shell">
          <Navbar />
          <main id="main" className="main-content">
            {children}
          </main>
          <Footer />
        </div>
        <BottomNav />
        <SearchOverlay />
        <NotificationCenter />
        <Toaster />
        <AutomationEngine />
        <PushSync />
        <Analytics />
        <JsonLd data={siteGraph()} />
      </body>
    </html>
  );
}
