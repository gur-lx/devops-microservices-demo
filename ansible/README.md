# Ansible provisioning

Automates GUIDE.md sections 1–2 (Docker + Jenkins on the head node, Docker +
deploy user + SSH trust on the managed node) using the Ansible control setup
you already have on the head EC2.

## 0. Merge the inventory

Don't replace your existing inventory file — just add the `[jenkins_server]`
and `[deploy_server]` groups from [inventory.example.ini](inventory.example.ini)
into it, pointing at the hosts/aliases you already use. `jenkins_server`
should resolve to the head node itself via `ansible_connection=local` (since
Ansible already runs there); `deploy_server` should reuse whatever
alias/IP/user you already have configured for the managed node.

Edit [vars.yml](vars.yml) and set `registry` to your actual Docker Hub
namespace.

## 1. Run the playbooks, in order

From the `ansible/` directory on the head node:

```bash
cd ansible
ansible-playbook site.yml
```

This runs, in order:

1. **playbook-jenkins.yml** — installs Docker on the head node, starts
   Jenkins in a container (host port from `jenkins_ui_port` in vars.yml,
   default 8081), generates an SSH keypair at
   `/var/lib/jenkins_ssh/jenkins_deploy_key`, and fetches the public half
   back to `ansible/files/jenkins_deploy_key.pub` on the control node.
   Prints the Jenkins initial admin password at the end.
2. **playbook-deploy-server.yml** — installs Docker on the managed node,
   creates a `deployer` user, authorizes the key fetched in step 1 for that
   user, creates `/opt/devops-microservices-demo`, and drops
   `docker-compose.prod.yml` + a generated `.env` in place there.

If you'd rather run them one at a time (e.g. to inspect the pub key before
authorizing it):

```bash
ansible-playbook playbook-jenkins.yml
cat files/jenkins_deploy_key.pub   # sanity check
ansible-playbook playbook-deploy-server.yml
```

## 2. Wire up Jenkins credentials

Open `http://<head-public-ip>:8081`, unlock with the password the playbook
printed (or re-fetch it with
`docker exec jenkins cat /var/jenkins_home/secrets/initialAdminPassword`),
install the suggested plugins plus **SSH Agent** and **Docker Pipeline**.

Then **Manage Jenkins → Credentials → Add Credentials**:

1. **SSH Username with private key**
   - ID: `deploy-server-ssh-key`
   - Username: `deployer`
   - Private key: paste the contents of the key the playbook generated:
     ```bash
     cat /var/lib/jenkins_ssh/jenkins_deploy_key
     ```
2. **Username with password**
   - ID: `dockerhub-credentials`
   - Your Docker Hub username + an access token (not your real password)

Update the `Jenkinsfile`'s `DEPLOY_HOST` to the managed node's IP/alias, then
continue with GUIDE.md section 3 (create the pipeline job + GitHub webhook).

## Re-running

Every task here is idempotent (`creates:` guards, `when: ... rc != 0`
checks) — safe to re-run `ansible-playbook site.yml` any time, e.g. after
pulling repo changes, without recreating the Jenkins container or
regenerating the SSH key.

## 3. Daily backups of the database and logs (optional S3 upload)
`playbook-backup.yml` installs [`backup.sh`](../scripts/backup.sh),
[`restore.sh`](../scripts/restore.sh) and
[`backup-with-alert.sh`](../scripts/backup-with-alert.sh) into
`/usr/local/lib/app-backup/` on the deploy server and adds a daily cron entry
(default 07:00 server time, `backup_cron_hour`/`backup_cron_minute`) for
`backup_user` (default `ubuntu`, must be in the `docker` group).

Each run writes `app-backup-<host>-<UTC time>.tar` into
`<backup_deploy_path>/backups/` containing a `pg_dump --format=custom` of
`appdb` taken from the running `postgres` container (consistent, no downtime;
the raw `data/postgres` folder is never copied), a tarball of the `logs/`
folder and a manifest with sizes and sha256 sums. If `backup_s3_bucket` is set
the file is uploaded to `s3://<bucket>/<prefix>/<host>/` with server-side
encryption (AES256) and checked afterwards. Local copies older than
`backup_keep_days` are deleted.

Settings are written to `/etc/default/app-backup` (mode 0600). Secrets are not
kept in `vars.yml`: pass the Google Chat webhook with `-e`.

1. (For S3) create the bucket with public access blocked and a lifecycle rule
   that expires old backups, e.g. after 30 days:
   ```bash
   aws s3api create-bucket --bucket my-app-backups --region ap-south-1 \
     --create-bucket-configuration LocationConstraint=ap-south-1
   aws s3api put-public-access-block --bucket my-app-backups \
     --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
   aws s3api put-bucket-lifecycle-configuration --bucket my-app-backups \
     --lifecycle-configuration '{"Rules":[{"ID":"expire-backups","Status":"Enabled","Filter":{"Prefix":"backups/"},"Expiration":{"Days":30}}]}'
   ```
2. Give the server's EC2 instance an IAM role (no access keys on the box):
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": ["s3:PutObject", "s3:GetObject"],
         "Resource": "arn:aws:s3:::my-app-backups/backups/*" },
       { "Effect": "Allow", "Action": "s3:ListBucket",
         "Resource": "arn:aws:s3:::my-app-backups" }
     ]
   }
   ```
   (`GetObject` is needed for the post-upload check and for restores.)
3. Run the playbook (the AWS CLI is installed only when a bucket or SNS topic is set):
   ```bash
   ansible-playbook playbook-backup.yml \
     -e backup_s3_bucket=my-app-backups \
     -e backup_google_chat_webhook_url="$GOOGLE_CHAT_WEBHOOK_URL"
   ```
   Without `-e backup_s3_bucket=...` (and none in `vars.yml`) backups stay local.
4. Check it on the server:
   ```bash
   /usr/local/lib/app-backup/backup.sh --dry-run   # what it would do
   /usr/local/lib/app-backup/backup-with-alert.sh  # real run, with alerting
   crontab -l                                      # confirm the schedule
   tail -f /var/log/app-backup.log                 # cron output
   ```
Restore: see "Backups and restore" in [GUIDE.md](../GUIDE.md).
`restore.sh` overwrites the database.

### Alerts
`backup-with-alert.sh` sends a message on failure (and on success when
`backup_notify_success: true`) with host, backup name, size, exit code and the
last log lines. Targets, both optional:
- Google Chat: `-e backup_google_chat_webhook_url=...` (Space settings > Apps & integrations > Webhooks).
- SNS email: `backup_sns_topic_arn` in `vars.yml`; add `sns:Publish` on that topic to the instance role.

The playbook also removes the old root cron entry and `/usr/local/bin/backup-to-s3.sh`
files from the previous auth-db based setup.
