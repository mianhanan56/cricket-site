import Link from 'next/link';
import { ON_INTENT } from '@/lib/intentPrefetch';
import Logo from '../brand/Logo';
import styles from './Footer.module.scss';

// `docked` links are already in the phone dock or its More sheet, so below desktop the footer drops
// them, and a column of nothing else with them.
const COLUMNS: Array<{ title: string; links: Array<{ href: string; label: string; docked?: boolean }> }> = [
  {
    title: 'Live',
    links: [
      { href: '/', label: 'Matches', docked: true },
      { href: '/fixtures', label: 'Fixtures', docked: true },
    ],
  },
  {
    title: 'Explore',
    links: [
      { href: '/series', label: 'Series', docked: true },
      { href: '/rankings', label: 'Rankings', docked: true },
      { href: '/records', label: 'Records', docked: true },
      { href: '/teams', label: 'Teams', docked: true },
      { href: '/players', label: 'Players', docked: true },
    ],
  },
  {
    title: 'Yours',
    links: [
      { href: '/my', label: 'My Cricket', docked: true },
      { href: '/automations', label: 'Alerts', docked: true },
      { href: '/search', label: 'Search', docked: true },
    ],
  },
  {
    title: 'PulseCrease',
    links: [
      { href: '/about', label: 'About' },
      { href: '/privacy', label: 'Privacy' },
      { href: '/terms', label: 'Terms' },
    ],
  },
];

export default function Footer() {
  return (
    <footer className={styles.footer}>
      <div className={styles.inner}>
        <div className={styles.brand}>
          <Link {...ON_INTENT} href="/" className={styles.logo} aria-label="PulseCrease home">
            <Logo />
          </Link>
          <p className={styles.tagline}>Live cricket scores, scorecards, fixtures and ICC rankings — every ball, as it happens.</p>
        </div>

        <nav className={styles.columns} aria-label="Footer">
          {COLUMNS.map((col) => (
            <div
              key={col.title}
              className={`${styles.column} ${col.links.every((l) => l.docked) ? styles.docked : ''}`}
            >
              <h2 className={styles.colTitle}>{col.title}</h2>
              {col.links.map((l) => (
                <Link
                  key={l.href}
                  {...ON_INTENT}
                  href={l.href}
                  className={`${styles.link} ${l.docked ? styles.docked : ''}`}
                >
                  {l.label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
      </div>

      <div className={styles.crease} aria-hidden="true" />
      <div className={styles.bottom}>
        <span>© {new Date().getFullYear()} PulseCrease</span>
        <span className={styles.shortcut}>
          Press <kbd>/</kbd> to search
        </span>
      </div>
    </footer>
  );
}
