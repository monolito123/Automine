const campaignKeys = ['utm_source', 'utm_medium', 'utm_campaign'];
function carryCampaign(destination, current = new URL(document.baseURI).searchParams) {
  for (const key of campaignKeys) {
    const value = current.get(key);
    if (value && !destination.searchParams.has(key)) {
      destination.searchParams.set(key, value.slice(0, 180));
    }
  }
  return destination;
}
for (const link of document.querySelectorAll('a[href]')) {
  const href = link.getAttribute('href');
  if (!/^(?:\.\.\/)?(?:[\w-]+\/)?[\w-]+\.html(?:[?#]|$)/.test(href)) continue;
  link.href = carryCampaign(new URL(href, document.baseURI)).href;
}
