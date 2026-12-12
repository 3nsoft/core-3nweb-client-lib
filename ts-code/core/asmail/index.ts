/*
 Copyright (C) 2015 - 2018, 2020 - 2022, 2025 - 2026 3NSoft Inc.
 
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

import { InboxOnServer, makeInboxOnServer } from './inbox';
import { errWithCause } from '../../lib-common/exceptions/error';
import { KeyringForASMail } from '../keyring';
import { ConfigOfASMailServer } from './config';
import { InboxPathForUser } from '../app-files';
import { Delivery } from './delivery';
import { StorageGetter } from '../../lib-common/xsp-fs/common';
import { GetSigner } from '../id-manager';
import { AsyncSBoxCryptor } from 'xsp-files';
import { makeSendingParamsHolder, SendingParamsHolder } from './sending-params';
import { Logger } from '../../lib-common/log-to-file';
import { ServiceLocatorMaker } from '../../lib-common/service-clients/networks';
import { MakeNet } from '..';
import { getOrMakeDirOnInit, uploadFolderChangesIfAny } from '../../lib-common/fs-utils/fs-sync-utils';
import { AsyncRNG } from '../../lib-common/crypto/rng-def';
import { AddressFilter, makeAddressFilter } from './filtering';

type WritableFS = web3n.files.WritableFS;
type Service = web3n.asmail.Service;
type FilteringRule = web3n.asmail.FilteringRule;

const INBOX_DATA_FOLDER = 'inbox';
const DELIVERY_DATA_FOLDER = 'delivery';
const SEND_PARAMS_DATA_FOLDER = 'sending-params';
const FILTERS_DATA_FOLDER = 'filtering';

export type MailCAPMaker = () => Service;


export class ASMail {

	private keyring: KeyringForASMail = (undefined as any);
	private address: string = (undefined as any);
	private inbox: InboxOnServer = (undefined as any);
	private delivery: Delivery = (undefined as any);
	private config: ConfigOfASMailServer = (undefined as any);
	private sendingParams: SendingParamsHolder = (undefined as any);
	private getReportAddressForDomain: Service['getReportAddressForDomain'] = (undefined as any);
	private filter: AddressFilter = (undefined as any);

	constructor(
		private readonly cryptor: AsyncSBoxCryptor,
		private readonly random: AsyncRNG,
		private readonly makeNet: MakeNet,
		private readonly inboxPathForUser: InboxPathForUser,
		private readonly logger: Logger
	) {
		Object.seal(this);
	}

	async init(
		address: string, getSigner: GetSigner,
		syncedFS: WritableFS, localFS: WritableFS,
		getStorages: StorageGetter, makeResolver: ServiceLocatorMaker,
		config: ConfigOfASMailServer, keyring: KeyringForASMail
	): Promise<void> {
		try {
			this.address = address;

			this.getReportAddressForDomain = makeResolver('report', this.logger.logError);

			// XXX this should be part of proper syncing logic
			// await getRemoteFolderChanges(syncedFS);

			this.config = config;

			this.keyring = keyring;

			await this.setupSendingParams(syncedFS);

			this.filter = await makeAddressFilter(
				await getOrMakeDirOnInit(syncedFS, FILTERS_DATA_FOLDER), this.logger.logError,
				this.applyNewFilteringRuleToPeersInfo.bind(this)
			);

			await Promise.all([
				this.setupInbox(syncedFS, localFS, getSigner, getStorages, makeResolver),
				this.setupDelivery(localFS, getSigner, makeResolver)
			]);

			await uploadFolderChangesIfAny(syncedFS);
			await syncedFS.close();
			await localFS.close();
		} catch (err) {
			throw errWithCause(err, 'Failed to initialize ASMail');
		}
	}

	private async setupSendingParams(syncedFS: WritableFS): Promise<void> {
		const fs = await getOrMakeDirOnInit(syncedFS, SEND_PARAMS_DATA_FOLDER);
		this.sendingParams = await makeSendingParamsHolder(
			fs, this.config.makeParamSetterAndGetter('anon-sender/invites'), this.random
		);
	}

	private async setupDelivery(
		localFS: WritableFS, getSigner: GetSigner,
		makeResolver: ServiceLocatorMaker
	): Promise<void> {
		const fs = await localFS.writableSubRoot(DELIVERY_DATA_FOLDER);
		this.delivery = await Delivery.makeAndStart(fs, {
			address: this.address,
			cryptor: this.cryptor,
			random: this.random,
			getSigner,
			asmailResolver: makeResolver('asmail', this.logger.logError),
			midResolver: makeResolver('mailerid', this.logger.logError),
			correspondents: {
				needIntroKeyFor: this.keyring.needIntroKeyFor,
				generateIntroKeysToSendMsg: this.keyring.generateIntroKeysToSendMsg,
				getEstablishedKeysToSendMsg: this.keyring.getEstablishedKeysToSendMsg,
				paramsForSendingTo: this.sendingParams.otherSides.get,
				newParamsForSendingReplies: this.sendingParams.thisSide.getUpdated,
				isAddressBlocked: this.filter.isAddressBlocked
			},
			notifyMsgProgress: () => { throw new Error(`Method not set`); },
			makeNet: this.makeNet,
			logError: this.logger.logError,
			logWarning: this.logger.logWarning
		});
	}

	private async setupInbox(
		syncedFS: WritableFS, localFS: WritableFS, getSigner: GetSigner,
		getStorages: StorageGetter, makeResolver: ServiceLocatorMaker
	): Promise<void> {
		const cachePath = this.inboxPathForUser(this.address);
		const inboxSyncedFS = await getOrMakeDirOnInit(syncedFS, INBOX_DATA_FOLDER);
		const inboxLocalFS = await localFS.writableSubRoot(INBOX_DATA_FOLDER);
		this.inbox = await makeInboxOnServer(
			cachePath, inboxSyncedFS, inboxLocalFS,
			{
				address: this.address,
				cryptor: this.cryptor,
				random: this.random,
				getSigner,
				getStorages,
				asmailResolver: makeResolver('asmail', this.logger.logError),
				correspondents: {
					msgDecryptor: this.keyring.decrypt,
					markOwnSendingParamsAsUsed: this.sendingParams.thisSide.setAsUsed,
					saveParamsForSendingTo: this.sendingParams.otherSides.set,
					midResolver: makeResolver('mailerid', this.logger.logError),
					isAddressBlocked: this.filter.isAddressBlocked
				},
				makeNet: this.makeNet,
				logError: this.logger.logError
			}
		);
	}

	makeASMailCAP(): Service {
		const w: Service = {
			getUserId: async () => this.address,
			delivery: this.delivery.makeCAP(),
			inbox: this.inbox.makeCAP(),
			config: this.config.makeCAP(),
			getReportAddressForDomain: this.getReportAddressForDomain,
			filter: this.filter.makeCAP()
		};
		return Object.freeze(w);
	};

	makePreflightOnlyASMailCAP(): Service {
		const { preFlight } = this.delivery.makeCAP();
		const w = {
			getUserId: async () => this.address,
			delivery: {
				preFlight
			}
		} as Service;
		return Object.freeze(w);
	};

	async close(): Promise<void> {
		await this.inbox.close();
		await this.delivery.close();
		await this.keyring.close();
		await this.sendingParams.close();
		this.filter.close();
	}

	suspendNetworkActivity(): void {
		this.inbox.suspendNetworkActivity();
	}

	resumeNetworkActivity(): void {
		this.inbox.resumeNetworkActivity();
	}

	get connectivityEvent$() {
		return this.inbox.connectivityEvent$;
	}

	private async applyNewFilteringRuleToPeersInfo(r: FilteringRule): Promise<void> {
		switch (r.ruleType) {
			case 'block-address': {
				const { username, domain } = r;
				const cAddr = `${username}@${domain}`;
				await this.keyring.forgetCorrespondentAt(cAddr);
				await this.sendingParams.forgetCorrespondentAt(cAddr);
				break;
			}
			case 'block-domain': {
				const { domain } = r;
				await this.keyring.forgetCorrespondentAt(domain);
				await this.sendingParams.forgetCorrespondentAt(domain);
				break;
			}
		}
	}

}
Object.freeze(ASMail.prototype);
Object.freeze(ASMail);


Object.freeze(exports);