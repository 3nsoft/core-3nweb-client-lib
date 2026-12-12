/*
 Copyright (C) 2015, 2017, 2020, 2022, 2025 - 2026 3NSoft Inc.
 
 This program is free software: you can redistribute it and/or modify it under
 the terms of the GNU General Public License as published by the Free Software
 Foundation, either version 3 of the License, or (at your option) any later
 version.
 
 This program is distributed in the hope that it will be useful, but
 WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 See the GNU General Public License for more details.
 
 You should have received a copy of the GNU General Public License along with
 this program. If not, see <http://www.gnu.org/licenses/>.
*/

/**
 * This defines a base class for some service's client that logs in with
 * MailerId and uses respectively authenticated session.
 */

import { Reply, RequestOpts, NetClient, OpenServiceEventsSource } from './request-utils';
import * as api from '../service-api/mailer-id/login';
import { startMidSession, authenticateMidSession } from './mailer-id/login';
import { assert } from '../assert';
import { MailerIdSigner } from '../crypto/mailerid-sigs/user';
import { makeUnexpectedStatusHTTPException } from '../exceptions/http';
import { AwaitableState } from '../processes/awaitable-state';

export type IGetMailerIdSigner = () => Promise<MailerIdSigner>;

export interface ServiceAccessParams {
	login: string;
	logout: string;
	canBeRedirected?: boolean;
}

type ConnectException = web3n.ConnectException;

export abstract class ServiceUser {

	private uri: string = (undefined as any);
	private get serviceURI(): string {
		return this.uri;
	}
	private set serviceURI(uriString: string) {
		const u = new URL(uriString);
		if (u.protocol !== 'https:') {
			if (!u.hostname.endsWith('.onion')) {
				throw new Error("Url protocol must be https.");
			}
		}
		if (!u.host) {
			throw new Error("Host name is missing.");
		}
		this.uri = `${u.protocol}//${u.host}${u.pathname}`;
		if (!this.uri.endsWith('/')) {
			this.uri += '/';
		}
	}

	private loginUrlPart: string;
	private logoutUrlEnd: string;

	private get loginUrl(): string {
		return `${this.serviceURI}${this.loginUrlPart}`;
	}

	public readonly connectedState = new AwaitableState();

	private redirectedFrom: string|undefined = undefined;
	private canBeRedirected: boolean;

	private sessionId: string|undefined = undefined;
	private loginProc: Promise<void>|undefined = undefined;

	protected constructor(
		public readonly userId: string,
		accessParams: ServiceAccessParams,
		private getSigner: IGetMailerIdSigner|undefined,
		private getInitServiceURI: () => Promise<string>,
		protected readonly net: NetClient
	) {
		this.loginUrlPart = accessParams.login;
		if ((this.loginUrlPart.length > 0) && !this.loginUrlPart.endsWith('/')) {
			this.loginUrlPart += '/';
		}
		this.logoutUrlEnd = accessParams.logout;
		this.canBeRedirected = !!accessParams.canBeRedirected;
	}

	private get isUriSet(): boolean {
		return (typeof this.serviceURI === 'string');
	}

	private throwOnBadServiceURI(): void {
		if (!this.isUriSet) {
			throw new Error(`Service uri is not a string: ${this.serviceURI}`);
		}
	}

	protected setGetterOfSigner(getSigner: IGetMailerIdSigner): void {
		if (this.getSigner) {
			throw new Error(`getSigner is already set`);
		}
		this.getSigner = getSigner;
	}

	/**
	 * This initializes service uri, if it hasn't been set, yet.
	 * Else, this function does nothing.
	 */
	private async initServiceURI(): Promise<void> {
		if (this.isUriSet) {
			return;
		}
		this.serviceURI = await this.getInitServiceURI();
		this.getInitServiceURI = undefined as any;
	}

	private async startSession(): Promise<string> {
		this.throwOnBadServiceURI();
		// make first call
		const fstReply = await startMidSession(
			this.userId, this.net, this.loginUrl
		);
		if (fstReply.sessionId) {
			return fstReply.sessionId;
		} else if (!this.canBeRedirected) {
			throw new Error(`Service ${this.serviceURI} redirects on MailerId login, while redirect is not allowed`);
		}
		// following redirect
		assert(!!fstReply.redirect);
		this.redirectedFrom = this.serviceURI;
		this.serviceURI = fstReply.redirect!;
		const sndReply = await startMidSession(
			this.userId, this.net, this.loginUrl
		);
		if (sndReply.sessionId) {
			return sndReply.sessionId;
		} else {
			throw new Error(`Redirected too many times. First redirect was from ${this.redirectedFrom} to ${this.serviceURI}. Second and forbidden redirect is to ${sndReply.redirect}`);
		}
	}

	private async authenticateSession(sessionId: string, midSigner: MailerIdSigner): Promise<void> {
		this.throwOnBadServiceURI();
		await authenticateMidSession(
			sessionId, midSigner, this.net, this.loginUrl
		);
	}

	/**
	 * This starts and authorizes a new session.
	 * @param midSigner is not needed, if signer-getter has been given to
	 * this object at construction time
	 * @return a promise, resolvable, when mailerId login successfully
	 * completes.
	 */
	async login(midSigner?: MailerIdSigner): Promise<void> {
		if (this.sessionId) { return; }
		if (this.loginProc) { return this.loginProc; }
		this.loginProc = (async () => {
			try {
				await this.initServiceURI();
				const sessionId = await this.startSession();
				if (!midSigner) {
					if (!this.getSigner) { throw new Error(`MailerId signer is not given, while signer getter is not set at construction time.`); }
					midSigner = await this.getSigner();
				}
				await this.authenticateSession(sessionId, midSigner);
				this.sessionId = sessionId;
			} finally {
				this.loginProc = (undefined as any);
			}
		})();
		return this.loginProc;
	}

	/**
	 * This method closes current session.
	 * @return a promise for request completion.
	 */
	async logout(): Promise<void> {
		if (!this.sessionId) { return; }
		this.throwOnBadServiceURI();
		const rep = await this.net.doBodylessRequest<void>({
			url: `${this.serviceURI}${this.logoutUrlEnd}`,
			method: 'POST',
			sessionId: this.sessionId
		});
		if ((rep.status === 200) || (rep.status === api.ERR_SC.needAuth)) {
			this.sessionId = (undefined as any);
		} else {
			throw makeUnexpectedStatusHTTPException(rep);
		}
	}

	private async callEnsuringLogin<T>(func: () => Promise<{ status: number; data?: T; }>): Promise<Reply<T>> {
		try {
			let reply: Reply<T>;
			if (this.loginProc || !this.sessionId) {
				await this.login();
				reply = await func() as Reply<T>;
			} else {
				// first attempt
				const initSessionId = this.sessionId;
				const rep = await func() as Reply<T>;
				if (rep.status !== api.ERR_SC.needAuth) { return rep; }

				// if auth is needed, do login and a second attempt
				if (this.sessionId === initSessionId) {
					this.sessionId = (undefined as any);
				}
				await this.login();
				reply = await func() as Reply<T>;
			}
			this.connectedState.setState();
			return reply;
		} catch (exc) {
			if ((exc as ConnectException).type === 'connect') {
				this.net.reset();
				this.connectedState.clearState();
			}
			throw exc;
		}
	}

	protected prepCallOpts(opts: RequestOpts, isWS?: true): RequestOpts {
		opts.sessionId = this.sessionId;
		if (opts.appPath) {
			if (isWS) {
				const columnInd = this.serviceURI.indexOf(':');
				const h = this.serviceURI.substring(0, columnInd);
				opts.url = `${(h === 'https') ? 'wss' : 'ws'}${this.serviceURI.substring(columnInd)}${opts.appPath}`;
			} else {
				opts.url = `${this.serviceURI}${opts.appPath}`;
			}
		} else if (!opts.url) { 
			throw new Error(`Missing both appPath and ready url in request options.`);
		}
		return opts;
	}

	protected doBodylessSessionRequest<T>(opts: RequestOpts): Promise<Reply<T>> {
		return this.callEnsuringLogin<T>(() => {
			this.prepCallOpts(opts);
			return this.net.doBodylessRequest(opts);
		});
	}

	protected doJsonSessionRequest<T>(opts: RequestOpts, json: any): Promise<Reply<T>> {
		return this.callEnsuringLogin<T>(() => {
			this.prepCallOpts(opts);
			return this.net.doJsonRequest(opts, json);
		});
	}

	protected doBinarySessionRequest<T>(opts: RequestOpts, bytes: Uint8Array|Uint8Array[]): Promise<Reply<T>> {
		return this.callEnsuringLogin<T>(() => {
			this.prepCallOpts(opts);
			return this.net.doBinaryRequest(opts, bytes);
		});
	}

	protected async openEventSrc(appPath: string): Promise<{
		req: RequestOpts;
		rep: Awaited<ReturnType<OpenServiceEventsSource>>
	}> {
		let reqOpts: RequestOpts;
		const { status, data: comm } = await this.callEnsuringLogin(async () => {
			reqOpts = this.prepCallOpts({ appPath, method: 'GET' }, true);
			const { status, comm: data } = await this.net.openEventSource(reqOpts);
			return { status, data };
		});
		return { req: reqOpts!, rep: { status, comm } };
	}

}
Object.freeze(ServiceUser.prototype);
Object.freeze(ServiceUser);


Object.freeze(exports);