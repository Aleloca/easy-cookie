import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { setTransport } from './api/client';
import { App } from './App';
import { I18nProvider } from './i18n';
import { createMockServer } from './mock/server';
import { useAutosave } from './lib/autosave';
import { renderHook } from '@testing-library/react';
import { catalog } from './api/endpoints';

function mount(path: string, loggedIn = true) {
  setTransport(createMockServer({ latency: 0, scenario: null, loggedIn }));
  catalog.reset();
  return render(
    <I18nProvider lang="it">
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe('console screens (mock mode)', () => {
  it('redirects to login and shows a clear error on wrong credentials', async () => {
    mount('/sites', false);
    expect(await screen.findByRole('heading', { name: 'Accedi alla console' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@b.it' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'sbagliata' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accedi' }));
    expect(await screen.findByText('Email o password non corretti.')).toBeTruthy();
  });

  it('lists sites with their published revision stamp', async () => {
    mount('/sites');
    expect(await screen.findByRole('link', { name: 'fermounattimo.it' })).toBeTruthy();
    expect(screen.getByText('non pubblicata')).toBeTruthy();
  });

  it('sets the register retention in the site settings', async () => {
    mount('/sites/site_demo/settings');
    const select = (await screen.findByLabelText('Conserva le registrazioni', {}, { timeout: 4000 })) as HTMLSelectElement;
    expect(select.value).toBe('');
    fireEvent.change(select, { target: { value: '24' } });
    const section = select.closest('section')!;
    fireEvent.click(within(section).getByRole('button', { name: 'Salva' }));
    expect(await within(section).findByText('Modifiche salvate.')).toBeTruthy();
  });

  it('expands a register row in place with the proof and its history', async () => {
    mount('/sites/site_fua/consents');
    const stamps = await screen.findAllByRole('button', { name: /Mostra la prova/ }, { timeout: 4000 });
    fireEvent.click(stamps[0]);
    expect(stamps[0].getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByText('Prova del consenso')).toBeTruthy();
    expect(await screen.findByText(/Storico di questo consentId/)).toBeTruthy();
  });
});

describe('service library', () => {
  it('adds catalog entries to the draft with their category and a provenance tag', async () => {
    mount('/sites/site_mv/config');
    fireEvent.click(await screen.findByRole('tab', { name: 'Servizi' }, { timeout: 4000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Aggiungi dalla libreria' }));
    const dialog = await screen.findByRole('dialog', { name: 'Aggiungi dalla libreria' });
    // GA4 is already in the draft: listed, but not selectable.
    const ga4 = await within(dialog).findByRole('checkbox', { name: /Google Analytics 4/ });
    expect((ga4 as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Intercom/ }));
    expect(within(dialog).getByText(/Verrà aggiunta anche la categoria Funzionalità/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Aggiungi 1 servizio' }));
    expect(await screen.findByText(/1 servizio aggiunto alla bozza, insieme alla categoria Funzionalità/)).toBeTruthy();
    expect(screen.getByText('dalla libreria: Intercom')).toBeTruthy();
  });

  it('browses the read-only catalog with an entry in detail', async () => {
    mount('/library/stripe');
    expect(await screen.findByRole('heading', { name: 'Stripe' }, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('__stripe_mid')).toBeTruthy();
    expect(screen.getByText(/Necessario solo nelle pagine di pagamento/)).toBeTruthy();
  });
});

describe('legal documents', () => {
  it('lists the three documents with stamp, placeholders and hosted URL', async () => {
    mount('/sites/site_fua/legal');
    expect(await screen.findByRole('link', { name: 'Cookie policy' }, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Termini e condizioni' })).toBeTruthy();
    expect(screen.getByText('Non pubblicato')).toBeTruthy();
    expect(screen.getAllByText('3 campi da compilare')).toHaveLength(2);
    expect(screen.getByText(/nel testo basta la riga \{\{cookie-table\}\}/)).toBeTruthy();
  });

  it('edits the draft, counts placeholders live and blocks publishing until they are filled', async () => {
    mount('/sites/site_fua/legal/privacy');
    const body = (await screen.findByLabelText(/Testo in Markdown/, undefined, { timeout: 4000 })) as HTMLTextAreaElement;
    expect(screen.getByRole('heading', { name: /3 campi da compilare/ })).toBeTruthy();
    fireEvent.change(body, { target: { value: `${body.value}\n\nTelefono: [[numero di telefono]]` } });
    expect(screen.getByRole('heading', { name: /4 campi da compilare/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Vai a «numero di telefono»/ }));
    expect(body.value.slice(body.selectionStart, body.selectionEnd)).toBe('[[numero di telefono]]');
    fireEvent.click(screen.getByRole('button', { name: 'Pubblica versione' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Restano 4 campi da compilare/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Timbra e pubblica' }));
    // The server refuses: the localized message shows in the dialog and nothing is published.
    expect(await within(dialog).findByText(/Ci sono ancora \[\[campi\]\] da compilare/)).toBeTruthy();
    expect(screen.queryByText(/pubblicata: è quella che vedono i visitatori/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Annulla' }));
    fireEvent.change(body, { target: { value: body.value.replace(/\[\[[^\]]*\]\]/g, 'x') } });
    fireEvent.click(screen.getByRole('button', { name: 'Pubblica versione' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Timbra e pubblica' }));
    expect(await screen.findByText(/pubblicata: è quella che vedono i visitatori/)).toBeTruthy();
  });

  it('sets the hosted cookie policy as the banner link', async () => {
    mount('/sites/site_fua/legal');
    const btn = await screen.findByRole('button', { name: 'Usa questa pagina come link del banner' }, { timeout: 4000 });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(btn);
    expect(await screen.findByText(/la bozza del banner ora rimanda a questa pagina/)).toBeTruthy();
  });
});

describe('OAuth consent and connected apps', () => {
  const qs = (o: Record<string, string> = {}) =>
    new URLSearchParams({
      client_id: 'mock_client',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
      state: 'xyz',
      ...o,
    }).toString();

  it('shows the client and the redirect host, and Allow calls the POST', async () => {
    const transport = createMockServer({ latency: 0, scenario: null, loggedIn: true });
    const spy = vi.fn(transport);
    setTransport(spy);
    const hrefSet = vi.fn();
    const orig = window.location;
    Object.defineProperty(window, 'location', { value: { ...orig, set href(v: string) { hrefSet(v); } }, configurable: true });
    render(
      <I18nProvider lang="it">
        <MemoryRouter initialEntries={[`/oauth/authorize?${qs()}`]}>
          <App />
        </MemoryRouter>
      </I18nProvider>,
    );
    const strongs = (await screen.findAllByText((_, el) => el?.tagName === 'STRONG')).map((e) => e.textContent);
    expect(strongs).toEqual(['Claude', 'claude.ai', 'admin@esempio.it']);
    fireEvent.click(screen.getByRole('button', { name: 'Consenti' }));
    await waitFor(() => expect(hrefSet).toHaveBeenCalled());
    expect(hrefSet.mock.calls[0][0]).toContain('code=mock_code');
    expect(hrefSet.mock.calls[0][0]).toContain('state=xyz');
    expect(spy.mock.calls.some(([u, i]) => String(u).endsWith('/oauth/authorize') && i?.method === 'POST')).toBe(true);
    Object.defineProperty(window, 'location', { value: orig, configurable: true });
  });

  it('shows an error and no Allow button for an invalid redirect_uri', async () => {
    mount(`/oauth/authorize?${qs({ redirect_uri: 'https://evil.example/cb' })}`);
    expect(await screen.findByText(/Richiesta di autorizzazione non valida/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Consenti' })).toBeNull();
  });

  it('lists connected apps and Revoke calls DELETE after confirming', async () => {
    const transport = createMockServer({ latency: 0, scenario: null, loggedIn: true });
    const spy = vi.fn(transport);
    setTransport(spy);
    render(
      <I18nProvider lang="it">
        <MemoryRouter initialEntries={['/connected-apps']}>
          <App />
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(await screen.findByText('Claude', { selector: 'td' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Revoca l’accesso di Claude/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoca accesso' }));
    await waitFor(() => expect(spy.mock.calls.some(([u, i]) => String(u).endsWith('/oauth/tokens/tok_1') && i?.method === 'DELETE')).toBe(true));
    expect(await screen.findByText('Nessuna app collegata')).toBeTruthy();
  });
});

describe('useAutosave', () => {
  it('debounces saves and reports status', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => {});
    const { result, rerender } = renderHook(({ v }) => useAutosave(v, save, { delay: 500 }), { initialProps: { v: { a: 1 } } });
    expect(result.current.status).toBe('saved');
    rerender({ v: { a: 2 } });
    expect(result.current.status).toBe('dirty');
    rerender({ v: { a: 3 } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ a: 3 });
    expect(result.current.status).toBe('saved');
    vi.useRealTimers();
  });

  it('flush saves immediately', async () => {
    const save = vi.fn(async () => {});
    const { result, rerender } = renderHook(({ v }) => useAutosave(v, save, { delay: 10_000 }), { initialProps: { v: { a: 1 } } });
    rerender({ v: { a: 2 } });
    await act(async () => {
      await result.current.flush();
    });
    expect(save).toHaveBeenCalledWith({ a: 2 });
    await waitFor(() => expect(result.current.status).toBe('saved'));
  });
});
