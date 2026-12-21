// The Copy button next to Heresay's address on the home page. Without scripts the button stays hidden, and a click on
// the address selects all of it (site.css). This is the site's only script.
for (const button of document.querySelectorAll('button[data-copy]')) {
  const source = document.getElementById(button.dataset.copy);
  if (!source) continue;
  button.hidden = false;
  let reset = 0;
  button.addEventListener('click', async () => {
    const text = source.textContent.trim();
    // Some browsers never answer when the clipboard is off limits, so give up after a moment.
    const copied = await Promise.race([
      navigator.clipboard?.writeText(text).then(() => true, () => false) ?? false,
      new Promise((done) => setTimeout(() => done(false), 1500)),
    ]);
    if (copied) {
      button.textContent = 'Copied';
    } else {
      // No clipboard: select the address so Ctrl+C or Cmd+C copies it.
      getSelection()?.selectAllChildren(source);
      button.textContent = 'Press Ctrl+C or ⌘C';
    }
    clearTimeout(reset);
    reset = setTimeout(() => { button.textContent = 'Copy'; }, 2500);
  });
}
