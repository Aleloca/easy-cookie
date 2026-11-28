# Reference for setup-easy-cookie

## Tracker to catalog search

| Grep hit | Search `search_catalog` for |
| --- | --- |
| `gtag(`, `googletagmanager.com/gtag` | Google Analytics 4 |
| `googletagmanager.com/gtm.js` | Google Tag Manager |
| `fbq(`, `connect.facebook.net` | Meta Pixel |
| `posthog` | PostHog |
| `hotjar` | Hotjar |
| `youtube.com/embed`, `youtube-nocookie.com` | YouTube |
| `player.vimeo.com` | Vimeo |
| `js.stripe.com` | Stripe |
| `recaptcha` | Google reCAPTCHA |
| `intercom` | Intercom |

Use the catalog result's category and id for `data-category` and `data-service`. If a search finds nothing, say so; do not invent an id.

## Blocking examples

```html
<script type="text/plain" data-category="measurement" data-service="ga4"
        data-src="https://www.googletagmanager.com/gtag/js?id=G-XXXX"></script>
<iframe data-category="experience" data-service="youtube"
        data-src="https://www.youtube-nocookie.com/embed/ID" width="560" height="315"></iframe>
<a href="#" data-ec-open-preferences>Cookie preferences</a>
```

## Next.js layout shape

```tsx
<html><head>
  <EasyCookieHeadRemote
    endpoint={process.env.NEXT_PUBLIC_EASY_COOKIE_ENDPOINT!}
    siteKey={process.env.NEXT_PUBLIC_EASY_COOKIE_KEY!} />
  {/* GTM / gtag after this */}
</head><body>
  <EasyCookieProvider remote={{ endpoint: process.env.NEXT_PUBLIC_EASY_COOKIE_ENDPOINT!, siteKey: process.env.NEXT_PUBLIC_EASY_COOKIE_KEY! }}>{children}</EasyCookieProvider>
</body></html>
```

Prefer the exact snippet from `get_integration`. In GTM, GA4 and Meta tags need a Custom Event trigger on `easy_cookie_update` (see packages/next/README.md).

## Legal pages in Next.js

`getLegalDocument({ endpoint, siteKey, kind, lang })` from `@easy-cookie/next/server` returns `{ title, html, ... }` or `null`; render with `LegalDocumentHtml` from `@easy-cookie/policy/react`. Full example: packages/next/README.md, "Legal pages from the consent server".
