'use strict';

const form = document.getElementById('account-form');
const errorMessage = document.getElementById('account-error');
const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') === 'signup' ? 'signup' : 'signin';
const isOutpost = params.get('product') === 'outpost';
const product = isOutpost
  ? { id: 'outpost', name: 'Outpost', page: 'outpost.html', price: '₹600', billing: '30-day pass (timer starts on activation)' }
  : { id: 'cluelessly', name: 'Cluelessly', page: 'index.html', price: '₹500', billing: 'One-time payment' };
const pricingUrl = `${product.page}#pricing`;
const signInUrl = `account.html?mode=signin&product=${product.id}`;
const checkoutUrl = `checkout.html?product=${product.id}`;

if (isOutpost) {
  document.body.classList.add('outpost-page');
}

const iconUrl = `assets/${product.id}-icon.png`;
document.querySelector('link[rel="icon"]').href = iconUrl;
for (const icon of document.querySelectorAll('[data-product-icon]')) {
  icon.src = iconUrl;
}

const wordmark = document.getElementById('account-wordmark');
wordmark.href = `${product.page}#top`;
wordmark.setAttribute('aria-label', `${product.name} home`);
document.getElementById('account-brand-name').textContent = product.name;
document.getElementById('account-product').textContent = `${product.name} for Windows`;
for (const link of document.querySelectorAll('[data-pricing-link]')) {
  link.href = pricingUrl;
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = !message;
}

async function postJson(endpoint, data = {}) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  const result = await response.json().catch(() => ({}));
  if (response.ok) return result;
  throw new Error(result.error ?? 'Try again in a moment.');
}

if (form) {
  const signup = mode === 'signup';
  const submit = form.querySelector('button[type="submit"]');
  const password = document.getElementById('account-password');
  const switchLink = document.getElementById('switch-link');
  document.title = `${signup ? 'Create an account' : 'Sign in'} · ${product.name}`;
  document.getElementById('account-caption').textContent =
    `${signup ? 'Create a dedicated account' : 'Sign in'} for ${product.name} (separate from ${isOutpost ? 'Cluelessly' : 'Outpost'}).`;

  if (signup) {
    const emphasis = document.createElement('em');
    emphasis.textContent = `${product.name}.`;
    document.getElementById('account-title').replaceChildren('Welcome to ', emphasis);
    document.getElementById('form-title').textContent = `Create ${product.name} account`;
    document.getElementById('switch-question').textContent = 'Already have an account?';
    switchLink.textContent = 'Sign in';
    switchLink.href = signInUrl;
    form.action = 'api/account/signup';
    password.autocomplete = 'new-password';
    password.setAttribute('aria-describedby', 'password-hint');
    document.getElementById('password-hint').hidden = false;
    submit.textContent = 'Create account';
  } else {
    document.getElementById('form-title').textContent = `Sign in to ${product.name}`;
    switchLink.href = `account.html?mode=signup&product=${product.id}`;
  }

  if (window.location.protocol === 'file:') {
    showError('Start the website to sign in or create an account.');
  } else {
    submit.disabled = false;
    fetch(`api/account?product=${encodeURIComponent(product.id)}`)
      .then((res) => {
        if (res.ok) window.location.replace(checkoutUrl);
      })
      .catch(() => {});
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const payload = {
      ...Object.fromEntries(new FormData(form)),
      product: product.id
    };
    submit.disabled = true;
    showError('');

    try {
      await postJson(`api/account/${mode}`, payload);
      window.location.replace(checkoutUrl);
    } catch (error) {
      showError(error instanceof TypeError ? 'The website server is temporarily unavailable. Please try again.' : error.message);
      submit.disabled = false;
    }
  });
} else {
  const signout = document.getElementById('signout');
  const payBtn = document.getElementById('pay-button');
  const payStatus = document.getElementById('payment-status');
  const licenseBox = document.getElementById('license-box');
  const licenseHeading = document.getElementById('license-heading');
  const licenseListEl = document.getElementById('license-list');
  const licenseMetaEl = document.getElementById('license-meta');
  const claimForm = document.getElementById('claim-payment-form');
  const claimInput = document.getElementById('claim-payment-id');
  const claimSubmit = document.getElementById('claim-payment-submit');
  let ownedLicenses = [];

  document.title = `Payment · ${product.name}`;
  document.getElementById('checkout-brand').textContent = `${product.name} checkout`;
  document.getElementById('checkout-billing').textContent = product.billing;
  document.getElementById('checkout-price').textContent = product.price;

  function describeLicenseStatus(license) {
    if (product.id !== 'outpost') {
      return `Active lifetime license for Cluelessly.`;
    }
    if (!license.expiresAt) {
      return `Unused pass — never expires until you submit it inside Outpost (30-day timer starts on redemption).`;
    }
    const expMs = new Date(license.expiresAt).getTime();
    if (expMs <= Date.now()) {
      return `Expired on ${new Date(license.expiresAt).toLocaleString()}.`;
    }
    return `Active 30-day pass — expires ${new Date(license.expiresAt).toLocaleString()}.`;
  }

  function renderLicenses(licenses) {
    const validList = (licenses || []).filter((l) => l && l.code);
    if (!validList.length) return;
    ownedLicenses = validList;
    licenseListEl.innerHTML = '';
    if (licenseHeading) {
      licenseHeading.textContent = validList.length > 1
        ? `Your Activation Codes (${validList.length})`
        : 'Your Activation Code';
    }
    for (const item of validList) {
      const wrap = document.createElement('div');
      wrap.className = 'license-item';

      const row = document.createElement('div');
      row.className = 'license-code-row';

      const codeEl = document.createElement('code');
      codeEl.className = 'license-code';
      codeEl.textContent = item.code;

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'license-copy-btn';
      copy.textContent = 'Copy code';
      copy.addEventListener('click', async () => {
        await navigator.clipboard.writeText(item.code);
        copy.textContent = 'Copied!';
        setTimeout(() => {
          copy.textContent = 'Copy code';
        }, 1800);
      });

      row.append(codeEl, copy);
      const meta = document.createElement('p');
      meta.className = 'license-item-meta';
      meta.textContent = describeLicenseStatus(item);
      wrap.append(row, meta);
      licenseListEl.append(wrap);
    }

    licenseBox.hidden = false;
    if (product.id === 'outpost') {
      licenseMetaEl.textContent = 'You can stack unused Outpost passes ahead of time. Each pass only starts its 30-day timer when redeemed inside Outpost.';
      payBtn.hidden = false;
      payBtn.textContent = 'Buy another 30-day code (₹600)';
    } else {
      licenseMetaEl.textContent = 'Paste this code into Cluelessly to unlock it on your PC.';
      payBtn.hidden = true;
      if (claimForm) claimForm.hidden = true;
      payStatus.textContent = 'Payment verified. Copy your activation code above.';
    }
  }

  function renderLicense(license) {
    if (!license || !license.code) return;
    const merged = [license, ...ownedLicenses.filter((x) => x.code !== license.code)];
    renderLicenses(merged);
  }

  async function verifyRazorpayCallbackIfPresent() {
    if (!params.get('razorpay_payment_id') || !params.get('razorpay_signature')) return false;
    payStatus.textContent = 'Verifying your Razorpay payment…';
    try {
      const result = await postJson('api/checkout/verify-callback', {
        product: product.id,
        razorpay_payment_id: params.get('razorpay_payment_id'),
        razorpay_payment_link_id: params.get('razorpay_payment_link_id'),
        razorpay_payment_link_reference_id: params.get('razorpay_payment_link_reference_id'),
        razorpay_payment_link_status: params.get('razorpay_payment_link_status'),
        razorpay_signature: params.get('razorpay_signature')
      });
      renderLicense(result);
      window.history.replaceState({}, '', checkoutUrl);
      return true;
    } catch (error) {
      showError(error.message);
      return false;
    }
  }

  async function updateCheckout() {
    try {
      const response = await fetch(`api/account?product=${encodeURIComponent(product.id)}`);
      if (response.status === 401) {
        window.location.replace(signInUrl);
        return;
      }
      if (!response.ok) return;
      const account = await response.json();
      document.getElementById('checkout-email').textContent = account.email;
      document.getElementById('checkout-account').hidden = false;

      const list = Array.isArray(account.licenses) && account.licenses.length
        ? account.licenses
        : account.license
          ? [account.license]
          : [];
      if (list.length > 0) {
        renderLicenses(list);
        if (product.id !== 'outpost') {
          return;
        }
      }

      const verifiedNow = await verifyRazorpayCallbackIfPresent();
      if (verifiedNow) return;

      if (account.paymentReady) {
        payBtn.disabled = false;
        if (account.hasRazorpayApi) {
          payStatus.textContent =
            'Pay on the Razorpay page using the same email, then paste your Payment ID (pay_...) below to claim your code.';
          if (claimForm) claimForm.hidden = false;
        } else {
          payStatus.textContent =
            'Pay via the Razorpay link using your account email. Add RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET (or webhook secret) in .env to verify payments automatically.';
        }
      } else {
        payBtn.disabled = true;
        payStatus.textContent = 'Add your Razorpay Payment Link or API keys in .env to enable checkout.';
      }
    } catch {
      showError('The website server is temporarily unavailable. Please try again.');
    }
  }

  payBtn.addEventListener('click', async () => {
    payBtn.disabled = true;
    showError('');
    payStatus.textContent = 'Opening Razorpay payment page…';
    try {
      const result = await postJson('api/checkout/payment-link', { product: product.id });
      if (result.alreadyPaid && result.license) {
        renderLicense(result.license);
        return;
      }
      if (result.url) {
        if (result.mode === 'static') {
          const popup = window.open(result.url, '_blank', 'noopener');
          if (!popup) {
            window.location.assign(result.url);
            return;
          }
          payBtn.disabled = false;
          payStatus.textContent = 'Complete your payment in the Razorpay tab, then verify your Payment ID below.';
        } else {
          window.location.assign(result.url);
        }
      }
    } catch (error) {
      showError(error.message);
      payBtn.disabled = false;
      payStatus.textContent = 'Could not start Razorpay checkout.';
    }
  });

  if (claimForm) {
    claimForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      showError('');
      claimSubmit.disabled = true;
      try {
        const result = await postJson('api/checkout/verify-payment-id', {
          product: product.id,
          paymentId: claimInput.value.trim()
        });
        renderLicense(result);
      } catch (error) {
        showError(error.message);
      } finally {
        claimSubmit.disabled = false;
      }
    });
  }

  signout.addEventListener('click', async () => {
    signout.disabled = true;
    showError('');
    try {
      await postJson('api/account/signout', { product: product.id });
      window.location.replace(pricingUrl);
    } catch (error) {
      showError(error instanceof TypeError ? 'The website server is temporarily unavailable. Please try again.' : error.message);
      signout.disabled = false;
    }
  });

  window.addEventListener('pageshow', updateCheckout);
}
