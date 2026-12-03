import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { migratePersistedAuthSession } from '../index';
import { authService } from '../machine';
import Auth, { initializeAuthOnMount, syncAuthOnConfigChange } from './Auth';
import { AuthContext } from './AuthProvider';

describe('Auth component session lifecycle', () => {
  const sessionUser = {
    id: 'u1',
    email: 'user@example.com',
    nickname: null,
    picture: null,
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    lastLogin: null,
    lastTransaction: null,
    device: 'd1',
    deviceCreatedAt: '2026-01-01T00:00:00Z',
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
  };

  const baseConfigs = {
    enablePasswords: true,
    enablePasskeys: false,
    rpDomain: 'joori.ai',
  };

  function stubBrowser(initial?: string) {
    const store = new Map<string, string>();
    if (initial !== undefined) store.set('authState', initial);
    vi.stubGlobal('window', { location: { origin: 'https://joori.ai', search: '' } });
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    return store;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves a valid same-domain session across routine Auth mount and config updates', () => {
    const record = { v: 2, rpDomain: 'joori.ai', context: { sessionUser } };
    const store = stubBrowser(JSON.stringify(record));

    const service = authService({}, { authProviderConfigs: baseConfigs } as never);
    expect(service.state.matches('active.login.successfulLogin')).toBe(true);

    // Public <Auth> renders cleanly when mounted unconditionally (as in example/AuthComponent).
    expect(() =>
      renderToStaticMarkup(
        <AuthContext.Provider value={service}>
          <Auth />
        </AuthContext.Provider>,
      ),
    ).not.toThrow();

    // Routine mount + initial authProviderConfigs effect must not drop the session.
    const cleanup = initializeAuthOnMount(service as never);
    syncAuthOnConfigChange(service as never);

    expect(service.state.matches('active.login.successfulLogin')).toBe(true);
    expect(service.state.context.sessionUser).toEqual(sessionUser);
    expect(store.get('authState')).toBe(JSON.stringify(record));

    // Same-domain config update (AuthProvider rebuilds actor with new config, Auth syncs).
    cleanup();
    service.stop();
    const updatedService = authService({}, {
      authProviderConfigs: { ...baseConfigs, enablePasskeys: true },
    } as never);
    syncAuthOnConfigChange(updatedService as never);

    expect(updatedService.state.matches('active.login.successfulLogin')).toBe(true);
    expect(updatedService.state.context.authProviderConfigs?.enablePasskeys).toBe(true);
    expect(updatedService.state.context.sessionUser).toEqual(sessionUser);
    expect(store.get('authState')).toBe(JSON.stringify(record));

    // Explicit sign-out (RESET) still clears the persisted session.
    updatedService.send({ type: 'RESET' } as never);
    expect(updatedService.state.matches('inactive')).toBe(true);
    expect(store.has('authState')).toBe(false);
    updatedService.stop();
  });

  it('initializes signed-out Auth mounts to login.idle and clears storage on rpDomain change', () => {
    const store = stubBrowser();
    const signedOut = authService({}, { authProviderConfigs: baseConfigs } as never);
    expect(signedOut.state.matches('inactive')).toBe(true);

    initializeAuthOnMount(signedOut as never);
    syncAuthOnConfigChange(signedOut as never);
    expect(signedOut.state.matches('active.login.idle')).toBe(true);
    expect(store.has('authState')).toBe(false);
    signedOut.stop();

    // When rpDomain changes on config update, both actor and storage drop the old session.
    store.set(
      'authState',
      JSON.stringify({ v: 2, rpDomain: 'joori.ai', context: { sessionUser } }),
    );
    const domainChanged = authService({}, {
      authProviderConfigs: { ...baseConfigs, rpDomain: 'other.example' },
    } as never);
    expect(domainChanged.state.matches('inactive')).toBe(true);
    expect(store.has('authState')).toBe(false);

    syncAuthOnConfigChange(domainChanged as never);
    expect(domainChanged.state.matches('active.login.idle')).toBe(true);
    expect(store.has('authState')).toBe(false);
    domainChanged.stop();
  });

  it('exports migratePersistedAuthSession for eager consumer startup migration', () => {
    const store = stubBrowser(
      JSON.stringify({
        value: { active: { login: 'successfulLogin' } },
        context: {
          authProviderConfigs: { rpDomain: 'joori.ai' },
          sessionUser: { ...sessionUser, passwordHash: 'argon2d-secret-hash' },
        },
        history: { event: { payload: { passwordHash: 'argon2d-secret-hash' } } },
      }),
    );

    const migrated = migratePersistedAuthSession(localStorage);
    expect(migrated).toEqual({
      v: 2,
      rpDomain: 'joori.ai',
      context: { sessionUser },
    });
    expect(store.get('authState')).not.toContain('argon2d-secret-hash');
    expect(store.get('authState')).toBe(JSON.stringify(migrated));
  });
});
