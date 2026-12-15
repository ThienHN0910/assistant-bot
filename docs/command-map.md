# Command and feature map

All Telegram commands, callbacks and text go through the configured Telegram ID allowlist. The Dashboard uses the configured Google account. Both channels share the Deployment Registry, Node Registry and notes file.

| Telegram command | Flow and purpose |
| --- | --- |
| `/start` | Shows the persistent quick-access keyboard and help. |
| `/status` | Collects live Master telemetry and Worker metrics, with a per-node offline result. |
| `/nodes` | Reads the Node Registry and probes Workers for reachability and round-trip time. |
| `/ip` | Queries a public IP service from the Master. |
| `/uptime [node]` | Shows uptime for one node or the whole cluster. |
| `/ps [node]` | Displays the top processes by memory for the selected node. Defaults to the Master. |
| `/logs [node] [count]` | Reads the configured PM2 log or requests a Worker log tail. Defaults to the Master and 20 lines. |
| `/notes [clear]` | Reads the last ten note lines or clears the file. Plain text adds time-stamped notes. |
| `/deploy` | Lists already uploaded ZIPs and offers target node selection. A pasted GitHub link opens an inspection and confirmation flow with rename and cancel. |
| `/deploy_web <project> <file.zip>` | Deploys an already uploaded ZIP directly to the Master. |
| `/web_list` | Combines Deployment Registry rows with legacy deployments and offers refresh, measurement and confirmed removal. |
| `/web_remove <project>` | Directly asks the coordinator to remove a deployment and its owned DNS record. |
| `/perf <project, domain or URL>` | Measures HTTP response timings, then retrieves PageSpeed data. Public URLs including paths are supported. |
| `/sh [node] <alias>` | Runs a named allowlisted operation on the Master or Worker with a timeout. |
| `/restart [node]` | Restarts the Master bot process or the selected Worker Agent. |
| `/update [node or all]` | Updates a selected service. For all nodes, the Workers update before the Master. |
| `/cleancache [node or all]` | Clears Linux cache and PM2 logs. The output reports results per node. |

## Dashboard and worker

The dashboard reverse proxy serves the SPA and its API. Public routes include health and login bootstrap. Management routes accept the verified operator session. Telemetry calls select each node, local or remote. The web terminal, log viewer, process viewer and maintenance controls use the same cluster topology as Telegram. The Deploy dialog inspects a public GitHub repository and sends the confirmed request to the coordinator. Notes on either interface read and write the same file.

The Worker has a local health route. Metrics, logs, processes, static deploy and removal, allowlisted commands, restart, cleanup and self-update require the agent secret. The origin writes files and Nginx configuration. The Master coordinates DNS, verifies readiness, and retains Deployment Registry state for recovery.

See [operations and recovery](operations.md) and the [domain glossary](../CONTEXT.md).
