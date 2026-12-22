import { pageMeta } from '@/lib/seo';
import { CONTACT_EMAIL } from '@/lib/site';
import { InfoPage, InfoSection } from '@/components/info/InfoPage';

export const metadata = pageMeta({
  title: 'Terms of Use',
  description:
    'The terms for using PulseCrease: free to read and share, no scraping or automated collection, and scores provided as they are.',
  path: '/terms',
});

const UPDATED = '22 December 2026';

export default function TermsPage() {
  return (
    <InfoPage
      eyebrow="Terms"
      title="Terms of use"
      lead={`PulseCrease is free to read and to link to. Copying it by machine is not allowed. Last updated ${UPDATED}.`}
    >
      <InfoSection id="use" title="Using the site">
        <p>
          You may read PulseCrease, share links to any page and quote a score or a stat with a link back. By
          using the site you agree to these terms; if you don’t, please don’t use it.
        </p>
      </InfoSection>

      <InfoSection id="automated-access" title="Automated access">
        <p>Without written permission, you may not:</p>
        <ul>
          <li>scrape, crawl or bulk-download pages, scores, scorecards or statistics;</li>
          <li>call the site’s data endpoints from anything other than the site itself;</li>
          <li>get around rate limits, bot checks or any other access control;</li>
          <li>use the site’s content to build a competing service or to train AI models.</li>
        </ul>
        <p>
          Search engines may index public pages as set out in our robots.txt. Requests that break these rules
          may be blocked without notice.
        </p>
      </InfoSection>

      <InfoSection id="accuracy" title="Scores and statistics">
        <p>
          Live scores can lag the ground, and figures are sometimes corrected after a match. Everything is
          provided as it is, without any warranty, so please don’t rely on it for betting or other financial
          decisions.
        </p>
      </InfoSection>

      <InfoSection id="changes" title="Changes">
        <p>
          These terms may change; the date above moves when they do.
          {CONTACT_EMAIL && (
            <>
              {' '}
              Permission requests and questions: <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
            </>
          )}
        </p>
      </InfoSection>
    </InfoPage>
  );
}
