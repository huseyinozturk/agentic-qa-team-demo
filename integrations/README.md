# integrations/

The mocked third-party services, each a separate HTTP service with its own
failure-mode switches: `payment/` (phase 1C), `sellers/` and `shipping/`
(phase 3). Every service exposes `GET /admin/state` and `POST /admin/mode`.
Described in docs/mock-project-brief.md sections 3, 4 and 5.2. Fixed ports:
payment 4021, sellers 4022, shipping 4023.
