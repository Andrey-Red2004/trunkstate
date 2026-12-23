import { createContext, useContext, type ReactNode } from 'react';
import type { Store } from 'trunkstate';

const TrunkContext = createContext<Store | null>(null);

export interface TrunkProviderProps {
  store: Store;
  children: ReactNode;
}

export function TrunkProvider({ store, children }: TrunkProviderProps) {
  return <TrunkContext.Provider value={store}>{children}</TrunkContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(TrunkContext);
  if (!store) {
    throw new Error('trunkstate-react: useStore must be used inside a <TrunkProvider>');
  }
  return store;
}
