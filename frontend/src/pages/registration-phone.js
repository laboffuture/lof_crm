/* Country picker for student and parent phone numbers in registration. */
let wizPhoneCountries;
const wizCountryKeys = new WeakMap();

function wizPhoneFlag(country) {
  return `<span class="wiz-phone-flag flag:${country}" aria-hidden="true"></span>`;
}

function wizPhoneField(label, name, required) {
  const { d } = S.wiz;
  if (!wizPhoneCountries) {
    const labels = new Intl.DisplayNames(['en'], { type: 'region' });
    wizPhoneCountries = registrationPhone.getCountries().map((country) => ({
      country,
      name: labels.of(country),
      code: '+' + registrationPhone.getCountryCallingCode(country),
    })).sort((a, b) => a.name.localeCompare(b.name));
  }
  const branch = S.branches.find((b) => b.id === d.branch);
  const value = String(d[name] || '');
  const parsed = value.startsWith('+') ? registrationPhone.parsePhoneNumberFromString(value) : null;
  const country = parsed?.country || d[name + 'Country'] || ({ UAE: 'AE', India: 'IN' })[branch?.country];
  const selected = wizPhoneCountries.find((item) => item.country === country);
  const pickerId = 'wiz-countries-' + name;
  const pickerLabel = label + ' country calling code';
  const selectedLabel = selected ? `${pickerLabel}, ${selected.name} (${selected.code})` : pickerLabel;
  return `<div class="f" data-f="${name}">
    <label for="f_${name}">${esc(label)}${required ? ' <i>*</i>' : ''}</label>
    <div class="wiz-phone">
      <input type="hidden" name="${name}Country" value="${selected?.country || ''}">
      <button type="button" class="btn wiz-country-trigger" popovertarget="${pickerId}" aria-haspopup="listbox"
        data-wiz-country-trigger data-label="${esc(pickerLabel)}" aria-label="${esc(selectedLabel)}">
        <span class="wiz-country-value">${selected ? wizPhoneFlag(selected.country) + selected.code : 'Country code'}</span>
        ${ic('chevD')}
      </button>
      <div id="${pickerId}" class="wiz-country-list" popover="auto" role="listbox" tabindex="0" autofocus
        data-wiz-country-list aria-label="${esc(pickerLabel)}">
        ${wizPhoneCountries.map((item) => `<div id="${pickerId}-${item.country}" role="option"
          aria-selected="${item === selected}" data-act="wizPhonePick" data-country="${item.country}"
          data-name="${esc(item.name)}" data-code="${item.code}">
          ${wizPhoneFlag(item.country)}<span>${esc(item.name)} <span class="muted">(${item.code})</span></span>
        </div>`).join('')}
      </div>
      <input id="f_${name}" name="${name}" type="tel" inputmode="tel" autocomplete="tel"
        value="${esc(parsed?.country ? parsed.nationalNumber : value)}"${required ? ' data-change="wizDup"' : ''}>
    </div><div class="fe"></div>
  </div>`;
}

function wizInternationalPhone(value, country) {
  if (!value?.trim()) return '';
  return registrationPhone.parsePhoneNumberFromString(value, { defaultCountry: country || undefined, extract: false })?.number;
}

function wizHighlightCountry(list, option, block = 'nearest') {
  list.querySelector('.is-active')?.classList.remove('is-active');
  option.classList.add('is-active');
  list.setAttribute('aria-activedescendant', option.id);
  option.scrollIntoView({ block });
}

document.addEventListener('beforetoggle', (event) => {
  const list = event.target;
  if (event.newState !== 'open' || !list.matches?.('[data-wiz-country-list]')) return;
  const trigger = list.parentElement.querySelector('[data-wiz-country-trigger]');
  const rect = trigger.getBoundingClientRect();
  const width = Math.min(340, innerWidth - 16);
  const below = innerHeight - rect.bottom - 12;
  const above = rect.top - 12;
  const opensBelow = below >= 250 || below >= above;
  list.style.width = width + 'px';
  list.style.left = Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + 'px';
  list.style.top = opensBelow ? rect.bottom + 4 + 'px' : 'auto';
  list.style.bottom = opensBelow ? 'auto' : innerHeight - rect.top + 4 + 'px';
  list.style.maxHeight = Math.min(360, opensBelow ? below : above) + 'px';
  wizCountryKeys.delete(list);
  const selected = list.querySelector('[aria-selected="true"]') || list.firstElementChild;
  list.setAttribute('aria-activedescendant', selected.id);
}, true);

document.addEventListener('toggle', (event) => {
  const list = event.target;
  if (event.newState !== 'open' || !list.matches?.('[data-wiz-country-list]:popover-open')) return;
  const active = document.getElementById(list.getAttribute('aria-activedescendant'));
  wizHighlightCountry(list, active, 'center');
}, true);

ACT.wizPhonePick = (data, option) => {
  const list = option.parentElement;
  const field = list.parentElement;
  const trigger = field.querySelector('[data-wiz-country-trigger]');
  const number = field.querySelector('input[type="tel"]');
  field.querySelector('input[type="hidden"]').value = data.country;
  list.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
  option.setAttribute('aria-selected', 'true');
  trigger.querySelector('.wiz-country-value').innerHTML = wizPhoneFlag(data.country) + data.code;
  trigger.setAttribute('aria-label', `${trigger.dataset.label}, ${data.name} (${data.code})`);
  list.hidePopover();
  trigger.focus({ preventScroll: true });
  if (number.name === 'pmob') CHG.wizDup(number);
};

document.addEventListener('keydown', (event) => {
  const list = event.target.closest?.('[data-wiz-country-list]');
  if (!list || event.isComposing) return;
  const trigger = list.parentElement.querySelector('[data-wiz-country-trigger]');
  if (event.key === 'Tab' || event.key === 'Escape') {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
    }
    list.hidePopover();
    trigger.focus({ preventScroll: true });
    return;
  }
  const options = Array.from(list.children);
  const active = options.findIndex((option) => option.id === list.getAttribute('aria-activedescendant'));
  const next = { ArrowDown: active + 1, ArrowUp: active - 1, Home: 0, End: options.length - 1 }[event.key];
  if (next !== undefined) {
    event.preventDefault();
    wizCountryKeys.delete(list);
    wizHighlightCountry(list, options[Math.min(options.length - 1, Math.max(0, next))]);
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    const option = options[active];
    if (option) ACT.wizPhonePick(option.dataset, option);
  } else if (/^[\p{L}\p{N}+]$/u.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    const previous = wizCountryKeys.get(list);
    const now = Date.now();
    const key = event.key.toLowerCase();
    const term = (previous && now - previous.at < 900 ? previous.term : '') + key;
    wizCountryKeys.set(list, { term, at: now });
    const match = options.find(({ dataset }) => dataset.name.toLowerCase().startsWith(term) ||
      dataset.code.startsWith(term) || dataset.code.slice(1).startsWith(term)) ||
      options.find(({ dataset }) => dataset.country.toLowerCase() === term);
    if (match) wizHighlightCountry(list, match, 'center');
  }
}, true);
