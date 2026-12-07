(() => {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const header = document.getElementById('siteHeader');
  const revealElements = document.querySelectorAll('.reveal');
  document.documentElement.classList.add('enhanced');

  if (header) {
    const setHeaderState = () => header.classList.toggle('scrolled', window.scrollY > 24);
    window.addEventListener('scroll', setHeaderState, { passive: true });
    setHeaderState();
  }

  if ('IntersectionObserver' in window && !reducedMotion.matches) {
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      }
    }, { threshold: 0.08 });
    revealElements.forEach(element => observer.observe(element));
  } else {
    revealElements.forEach(element => element.classList.add('is-visible'));
  }

  const menuToggle = document.querySelector('.menu-toggle[aria-controls]');
  const menu = menuToggle && document.getElementById(menuToggle.getAttribute('aria-controls'));
  if (menu) {
    menuToggle.hidden = false;
    const setMenu = expanded => {
      menu.classList.toggle('open', expanded);
      menuToggle.setAttribute('aria-expanded', String(expanded));
    };
    menuToggle.addEventListener('click', () => setMenu(!menu.classList.contains('open')));
    menu.addEventListener('click', event => {
      if (event.target.closest('a')) setMenu(false);
    });
    document.addEventListener('click', event => {
      if (!menu.contains(event.target) && !menuToggle.contains(event.target)) setMenu(false);
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && menu.classList.contains('open')) {
        setMenu(false);
        menuToggle.focus();
      }
    });
  }

  const mockup = document.getElementById('mockupCard');
  const heroVisual = mockup && mockup.closest('.hero-visual');
  if (heroVisual && !reducedMotion.matches && window.matchMedia('(hover: hover) and (min-width: 901px)').matches) {
    heroVisual.addEventListener('pointermove', event => {
      const bounds = heroVisual.getBoundingClientRect();
      const x = (event.clientX - bounds.left) / bounds.width - 0.5;
      const y = (event.clientY - bounds.top) / bounds.height - 0.5;
      mockup.style.transform = 'rotateX(' + (y * -6) + 'deg) rotateY(' + (x * 6) + 'deg) translateY(-4px)';
    });
    heroVisual.addEventListener('pointerleave', () => {
      mockup.style.transform = '';
    });
  }

  const arrivalKey = 'cluelessly.product-arrival';
  const onOutpost = document.body.classList.contains('outpost-page');
  let curtain;

  function showCurtain(destinationIsOutpost) {
    curtain = document.createElement('div');
    curtain.className = 'product-curtain';
    curtain.setAttribute('aria-hidden', 'true');

    const brand = document.createElement('span');
    brand.className = 'product-curtain-brand';
    const icon = document.createElement('img');
    icon.className = 'app-icon';
    icon.src = destinationIsOutpost ? 'assets/outpost-icon.png' : 'assets/cluelessly-icon.png';
    icon.alt = '';
    icon.width = 64;
    icon.height = 64;
    brand.append(icon, destinationIsOutpost ? 'Outpost' : 'Cluelessly');

    curtain.append(brand);
    document.body.append(curtain);
    return { overlay: curtain, brand };
  }

  function removeCurtain() {
    curtain?.remove();
    curtain = undefined;
  }

  if (typeof Element.prototype.animate !== 'function') return;

  try {
    const arrival = JSON.parse(sessionStorage.getItem(arrivalKey));
    sessionStorage.removeItem(arrivalKey);
    if (!reducedMotion.matches && arrival?.url === location.href && Date.now() - arrival.time < 8000) {
      const { overlay } = showCurtain(onOutpost);
      overlay.animate([{ opacity: 1 }, { opacity: 0 }], {
        delay: 60,
        duration: 390,
        easing: 'ease-out',
        fill: 'both'
      }).finished.then(removeCurtain, removeCurtain);
    }
  } catch {
    // Ordinary links continue to work if browser storage is unavailable.
  }

  window.addEventListener('pageshow', event => {
    if (event.persisted) removeCurtain();
  });

  document.querySelectorAll('[data-product-transition]').forEach(link => {
    link.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey ||
          event.metaKey || event.shiftKey || reducedMotion.matches) return;

      event.preventDefault();
      if (curtain) return;

      const destination = link.href;
      const bounds = link.getBoundingClientRect();
      const round = getComputedStyle(link).borderTopLeftRadius;
      const pixel = value => Math.max(0, value) + 'px';
      const startingInset = [
        bounds.top,
        window.innerWidth - bounds.right,
        window.innerHeight - bounds.bottom,
        bounds.left
      ].map(pixel).join(' ');
      const { overlay, brand } = showCurtain(!onOutpost);

      const navigate = () => {
        try {
          sessionStorage.setItem(arrivalKey, JSON.stringify({ url: destination, time: Date.now() }));
        } catch {
          // Navigation does not require browser storage.
        }
        location.assign(destination);
      };

      brand.animate([{ opacity: 0 }, { opacity: 1 }], {
        delay: 320,
        duration: 285,
        fill: 'both'
      });
      overlay.animate([
        { clipPath: 'inset(' + startingInset + ' round ' + round + ')' },
        { clipPath: 'inset(0px round 0px)' }
      ], {
        duration: 660,
        easing: 'cubic-bezier(0.65, 0.05, 0.18, 1)',
        fill: 'both'
      }).finished.then(navigate, navigate);
    });
  });
})();
