/** An open shadow root with a slot, and a closed one that pages can't see into. */
class PromoCard extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    const title = document.createElement('h2');
    title.textContent = 'Spring sale';
    const slot = document.createElement('slot');
    const button = document.createElement('button');
    button.textContent = 'Claim offer';
    root.append(title, slot, button);
  }
}

class SecureLogin extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({ mode: 'closed' });
    const label = document.createElement('label');
    label.textContent = 'Username';
    const input = document.createElement('input');
    label.append(input);
    const button = document.createElement('button');
    button.textContent = 'Sign in';
    root.append(label, button);
  }
}

customElements.define('promo-card', PromoCard);
customElements.define('secure-login', SecureLogin);
