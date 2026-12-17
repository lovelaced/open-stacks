// Where the site finds things. Everything here is public.

declare const __ROOT_CID__: string;

/** The index root this build of the site was made with. The site starts from it and then looks for a newer one. */
export const BAKED_ROOT: string = __ROOT_CID__;

export const BULLETIN_GATEWAY = 'https://paseo-bulletin-next-ipfs.polkadot.io';
export const BULLETIN_RPC = 'https://paseo-bulletin-next-rpc.polkadot.io';

/** Set while developing to read the index from this same server and skip the chain. */
export const LOCAL_INDEX: boolean = import.meta.env.VITE_LOCAL_INDEX === '1';

export const RESULTS_PER_PAGE = 20;
