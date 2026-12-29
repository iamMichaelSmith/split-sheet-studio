document.addEventListener('submit', event => {
  const message = event.target.dataset.confirm;
  if (message && !window.confirm(message)) event.preventDefault();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    document.querySelectorAll('.mobile-navigation[open]').forEach(menu => {
      menu.open = false;
      menu.querySelector('summary').focus();
    });
    document.querySelectorAll('dialog.screenshot-lightbox[open]').forEach(dialog => dialog.close());
  }
});

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-hero-video]').forEach(stage => {
    const video = stage.querySelector('video');
    const playButton = stage.querySelector('[data-hero-video-play]');
    if (!video || !playButton) return;

    const hidePosterChrome = () => {
      stage.classList.add('is-playing');
      video.setAttribute('controls', '');
    };
    const showPosterChrome = () => {
      if (!video.paused) return;
      stage.classList.remove('is-playing');
      video.removeAttribute('controls');
    };

    playButton.addEventListener('click', () => {
      hidePosterChrome();
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => showPosterChrome());
      }
    });

    video.addEventListener('play', hidePosterChrome);
    video.addEventListener('pause', showPosterChrome);
    video.addEventListener('ended', showPosterChrome);
  });

  document.querySelectorAll('[data-screenshot-zoom]').forEach(trigger => {
    trigger.addEventListener('click', event => {
      event.preventDefault();
      const src = trigger.getAttribute('href') || trigger.dataset.fullSrc;
      const alt = trigger.dataset.alt || trigger.querySelector('img')?.alt || 'Plugin screenshot';
      const dialog = document.querySelector('[data-screenshot-lightbox]');
      const image = dialog?.querySelector('img');
      if (!dialog || !image || !src) return;
      image.src = src;
      image.alt = alt;
      if (typeof dialog.showModal === 'function') dialog.showModal();
    });
  });

  document.querySelectorAll('[data-screenshot-lightbox]').forEach(dialog => {
    dialog.addEventListener('click', event => {
      if (event.target === dialog) dialog.close();
    });
    dialog.querySelector('[data-screenshot-close]')?.addEventListener('click', () => dialog.close());
  });
});
