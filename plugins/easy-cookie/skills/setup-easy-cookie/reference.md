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

## Inline and next/script trackers

Inline script, blocked until consent (the core runtime copies the body into a fresh script when the category or service is granted; `data-src` is optional):

```html
<script type="text/plain" data-category="marketing" data-service="meta-pixel">
  !function(f,b,e,v,n,t,s){/* Meta Pixel body */}(window,document,'script');
  fbq('init', 'XXXX'); fbq('track', 'PageView');
</script>
```

In Next, a `next/script` `<Script>` (inline or `src`) starts on its own. The docs do not state that `type`/`data-*` pass through it, so replace it with a plain script in the layout:

```tsx
<script type="text/plain" data-category="measurement" data-service="ga4"
  data-src="https://www.googletagmanager.com/gtag/js?id=G-XXXX" />
<script type="text/plain" data-category="measurement" data-service="ga4"
  dangerouslySetInnerHTML={{ __html: "window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('js',new Date());gtag('config','G-XXXX');" }} />
```

Or use GTM, the pattern in packages/next/README.md: `<EasyCookieHeadRemote>` first, then the GTM `<Script>` (GTM is the consent-aware loader and is not blocked). GA4/Ads/Meta tags live in GTM with a Custom Event trigger on `easy_cookie_update`. Do not also add gtag directly for the same tag.

## Next.js layout shape

Use the same variable names the project already has; otherwise these (from packages/next/README.md):

```tsx
<html><head>
  <EasyCookieHeadRemote
    endpoint={process.env.NEXT_PUBLIC_CONSENT_ENDPOINT!}
    siteKey={process.env.NEXT_PUBLIC_CONSENT_SITE_KEY!} />
  {/* GTM / gtag after this */}
</head><body>
  <EasyCookieProvider remote={{ endpoint: process.env.NEXT_PUBLIC_CONSENT_ENDPOINT!, siteKey: process.env.NEXT_PUBLIC_CONSENT_SITE_KEY! }}>{children}</EasyCookieProvider>
</body></html>
```

Prefer the exact snippet from `get_integration`. In GTM, GA4 and Meta tags need a Custom Event trigger on `easy_cookie_update` (see packages/next/README.md).

## Legal pages in Next.js

`getLegalDocument({ endpoint, siteKey, kind, lang })` from `@easy-cookie/next/server` returns `{ title, html, ... }` or `null`; render with `LegalDocumentHtml` from `@easy-cookie/policy/react`. Full example: packages/next/README.md, "Legal pages from the consent server".
