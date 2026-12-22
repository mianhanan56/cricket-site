import type { MetadataRoute } from 'next';
import { SITE_URL as SITE } from '../lib/site';

// AI-training and bulk-scraping crawlers. Search engines (Googlebot, Bingbot) stay allowed;
// Google-Extended and Applebot-Extended are opt-outs from training only, not from search.
const BLOCKED_CRAWLERS = [
  'GPTBot',
  'CCBot',
  'ClaudeBot',
  'anthropic-ai',
  'Google-Extended',
  'Applebot-Extended',
  'Bytespider',
  'meta-externalagent',
  'Amazonbot',
  'cohere-ai',
  'Diffbot',
  'omgili',
  'ImagesiftBot',
  'Timpibot',
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: '*', allow: '/', disallow: ['/api/', '/search'] },
      { userAgent: BLOCKED_CRAWLERS, disallow: '/' },
    ],
    sitemap: `${SITE}/sitemap.xml`,
  };
}
