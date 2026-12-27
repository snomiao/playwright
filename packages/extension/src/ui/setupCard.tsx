/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { openSetupRequest } from './setupRequest';
import { getOrCreateAuthToken } from './token';

import type { SetupAddress, SetupRequest } from './setupRequest';

/** So long the page has to be in front, without a break, before Allow works. A click that was meant for something else comes sooner. */
const IN_FRONT_MS = 1000;

type State =
  | { type: 'asking' }
  | { type: 'gone' }
  | { type: 'done' }
  | { type: 'open' | 'sending'; request: SetupRequest };

/** True once the page has been in front for a while, from `isShown` on. */
function useSettled(isShown: boolean): boolean {
  const [isSettled, setSettled] = useState(false);
  useEffect(() => {
    if (!isShown)
      return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      clearTimeout(timer);
      setSettled(false);
      if (document.visibilityState === 'visible' && document.hasFocus())
        timer = setTimeout(() => setSettled(true), IN_FRONT_MS);
    };
    look();
    window.addEventListener('focus', look);
    window.addEventListener('blur', look);
    document.addEventListener('visibilitychange', look);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', look);
      window.removeEventListener('blur', look);
      document.removeEventListener('visibilitychange', look);
    };
  }, [isShown]);
  return isSettled;
}

/** `address` is null when nobody can be asked at it. */
export const SetupCard: React.FC<{ address: SetupAddress | null }> = ({ address }) => {
  const [state, setState] = useState<State>({ type: address ? 'asking' : 'gone' });
  const isSettled = useSettled(state.type === 'open');

  useEffect(() => {
    document.title = 'Allow rech setup?';
    if (address)
      openSetupRequest(address).then(request => setState({ type: 'open', request }), () => setState({ type: 'gone' }));
  }, [address]);

  if (state.type === 'asking')
    return <div className='setup-card' role='status'>Asking rech setup…</div>;
  if (state.type === 'gone')
    return <div className='setup-card' role='status'>This setup isn't waiting any more. If your terminal has opened another page, use that one. Otherwise run <code>rech setup</code> again.</div>;
  if (state.type === 'done')
    return <div className='setup-card' role='status'>Setup has it. Go back to the terminal.</div>;

  const { request } = state;
  const onAllow = async (event: React.MouseEvent) => {
    if (!event.isTrusted || !isSettled || state.type !== 'open')
      return;
    setState({ type: 'sending', request });
    // The token of this moment: the user may just have made a new one below.
    await request.allow(getOrCreateAuthToken()).then(() => setState({ type: 'done' }), () => setState({ type: 'gone' }));
  };

  return (
    <div className='setup-card'>
      <h1>Allow rech setup to use this Chrome profile?</h1>
      <p>A program asks for this profile's token. It says that it is <code>rech setup</code> on <Name>{request.computer}</Name>. Is that this computer?</p>
      <p>It asked for the profile <Name>{request.profile}</Name>. This page can't tell whether this window is that profile. Check it at the top right of Chrome.</p>
      <p>Your terminal must show the same code:</p>
      <div className='setup-code'>{request.code}</div>
      <p>With the token, programs can use everything in this profile, including the sites where you are signed in, until you make a new token on this page.</p>
      <div className='setup-actions'>
        <button className='button setup-allow' disabled={!isSettled || state.type !== 'open'} onClick={onAllow}>Allow</button>
        <span>Not you, or another code? Close this tab.</span>
      </div>
    </div>
  );
};

// A name in a script from right to left must not move the words around it.
const Name: React.FC<{ children: string }> = ({ children }) => <strong><bdi>{children}</bdi></strong>;
