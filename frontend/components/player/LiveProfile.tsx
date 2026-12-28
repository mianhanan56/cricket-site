'use client';

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import type { PlayerProfile } from '@/types';
import { useRefresh } from '@/hooks/useRefresh';
import { getApiPlayerPage } from '@/lib/api';
import { profileBehind, recentMatchIds } from '@/lib/playerForm';

const ProfileContext = createContext<PlayerProfile | null>(null);

export function useLiveProfile(): PlayerProfile {
  const profile = useContext(ProfileContext);
  if (!profile) throw new Error('useLiveProfile needs a LiveProfile above it');
  return profile;
}

/** The player's profile, read again in the browser: the page's HTML can be hours old. */
export function LiveProfile({ served, children }: { served: PlayerProfile; children: ReactNode }) {
  const [profile, setProfile] = useState(served);
  useRefresh(
    (again) => {
      getApiPlayerPage(served.id, { again })
        .then((next) => next && setProfile((held) => (profileBehind(next, held) ? held : next)))
        .catch(() => {});
    },
    useMemo(() => recentMatchIds(profile), [profile])
  );
  return <ProfileContext.Provider value={profile}>{children}</ProfileContext.Provider>;
}
