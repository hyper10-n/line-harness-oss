// Cloudflare Worker for link.magical-pass.com
// Redirects short URLs to LINE Harness /auth/line with tracking params

const GTM_ID = "GTM-KCPRDDKM";

// GTM コンテナの読み込み → Pixel タグの発火 → ビーコン送信の猶予
const REDIRECT_DELAY_MS = 1500;

const LINE_HARNESS_URL = "https://line-crm-worker.shu-takagi.workers.dev";

const ROUTES = {
  line: {
    ref: "ig_profile",
  },
};

function buildRedirectUrl(path, query) {
  const conf = ROUTES[path];
  if (!conf) return null;

  const url = new URL(`${LINE_HARNESS_URL}/auth/line`);
  url.searchParams.set("ref", conf.ref);

  // 広告トラッキング用パラメータを引き継ぐ
  for (const [k, v] of Object.entries(query)) {
    if (/^utm_|^fbclid$|^gclid$|^mtid$/.test(k)) {
      url.searchParams.set(k, v);
    }
  }

  return url.toString();
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/+/, "");
    const query = Object.fromEntries(url.searchParams.entries());

    const redirectUrl = buildRedirectUrl(path, query);
    if (!redirectUrl) {
      return new Response("Not Found", { status: 404 });
    }

    const html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LINE 友だち追加</title>

<!-- Google Tag Manager -->
<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','${GTM_ID}');</script>
<!-- End Google Tag Manager -->
</head>
<body>
<!-- Google Tag Manager (noscript) -->
<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${GTM_ID}"
height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>
<!-- End Google Tag Manager (noscript) -->

<script>
setTimeout(function() {
  window.location.href = '${redirectUrl}';
}, ${REDIRECT_DELAY_MS});
</script>
<noscript>
  <meta http-equiv="refresh" content="2;url=${redirectUrl}">
  <p>リダイレクト中... <a href="${redirectUrl}">こちらをクリック</a></p>
</noscript>
</body>
</html>`;

    return new Response(html, {
      headers: {
        "Content-Type": "text/html;charset=UTF-8",
        "Cache-Control": "no-store",
      },
    });
  },
};
