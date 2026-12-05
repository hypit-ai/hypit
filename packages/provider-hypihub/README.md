# @hypit/provider-hypihub

`createHypiHubProvider({ id, credential, catalog })` binds one HypiHub account as Endpoints for the models of an
Execution Environment's Capability Catalog. Automated deployments can supply an API key in place of `credential`.
Configure the Catalog subset and concurrency in the surrounding Execution Environment.
`openNodeHypiHubEnvironment` from `@hypit/hypit/execution/node` loads the Catalog and supplies the default local
storage and account limits.

## Connect a HypiHub account

Call `openNodeHypiHubOAuthConnection()` and check `connection.status()`. This reads the credential slot
without refreshing the token or contacting HypiHub. The Node host uses Keychain on macOS and Credential
Manager on Windows. On Linux, including WSL, it uses an owner-private JSON file under
`${XDG_DATA_HOME:-$HOME/.local/share}/hypit/credentials/hypihub/`. Linux files are unencrypted, with access
restricted to the owner by the filesystem. For WSL, keep this directory on the Linux filesystem.
Hosts can explicitly supply a `HypiHubOAuthStore` backed by another private store. Each store serializes
changes to its credential slot, including rotation across processes that use the same slot.

To connect an empty slot, call `beginNodeHypiHubAuthorization(connection)` and open its
`authorizationUrl` in a browser. Await `authorization.result` for the loopback redirect. If the browser
cannot reach localhost, pass the `code#state` shown on the callback page to
`authorization.submit(codeWithState)`. A host without a local listener can select `{ manual: true }`.
Call `authorization.cancel()` to stop waiting for a callback.

Pass the connected object to `openNodeHypiHubEnvironment({ credential: connection })`. The Provider
refreshes the shared token pair when needed and replaces it in the same slot. Call
`connection.disconnect()` to revoke the session and clear the slot. Give another account its own
connection slot and Environment identity so saved receipts keep their account context.
Jobs with a receipt wait for the connection within their existing recovery deadline.

The Hypit distribution exposes this connection on its shared local Host.

```sh
hypit auth login
hypit execution doctor
hypit execution quote openai/gpt-image-2 --input request.json --json
```

`doctor` checks the credential and the account's model catalogue without rotating the token. `quote` computes the
price locally from the retail rate card on the model's catalogue entry, following HypiHub's billing formula, and
sends no pricing request. It returns the amount in HypiHub credits and USD when the request supplies every metered
quantity, and the unit rates with the missing quantities named otherwise. HypiHub's admission remains the authority
that reserves and settles the charge. The request file contains the same Model input accepted by `execution submit`.

## Supported models

The adapter translates the video-generation, image-generation, speech-synthesis, voice-design, voice-clone,
video-matting and transcription protocols, so it binds every Catalog model using them. Which of those models the
account can run, and within which limits, comes from HypiHub's own model catalogue (`/v1/models`): a model is
available when a card lists its Catalog id among its names, and the card's variants narrow modes, resolutions, aspect
ratios, durations, reference counts and tool parameters. A model no card lists is reported unavailable with that
reason. `hypit execution capabilities` shows the result per model.

The adapter reads the model's card before preparing or uploading inputs, and sends the card's own model id. Reference
files use HypiHub's negotiated upload transport, or the inline encoding the card states. Job submission uses the
Invocation ID as the idempotency key. Collection obtains fresh asset URLs with the job receipt and streams the assets
into the Invocation's Publication. Transcription uses the service's saved-transcription lookup when the response
provides a durable receipt.
