import groovy.transform.Field

// Posts a message to the Google Chat space configured via the
// 'google-chat-webhook' Secret text credential. Never fails the build if
// the webhook itself is down/misconfigured -- notification failures
// shouldn't take down an otherwise-successful pipeline.
def notifyGoogleChat(String message) {
    withCredentials([string(credentialsId: 'google-chat-webhook', variable: 'CHAT_WEBHOOK')]) {
        sh """
            echo "Posting to Google Chat..."
            curl -s -w '\\nHTTP status: %{http_code}\\n' -X POST -H 'Content-Type: application/json; charset=UTF-8' \
              -d '{"text": "${message}"}' \
              "\$CHAT_WEBHOOK" || true
        """
    }
}

// @Field is required here, not just a plain top-level `def` -- under
// Jenkins' CPS sandbox, a plain top-level `def` is a script-run() local,
// not a real field, so mutating it from inside a called function
// (timedStage) fails with "No such property: stageDurations for class:
// groovy.lang.Binding". @Field makes it an actual field of the generated
// script class, reliably accessible from anywhere in the file.
@Field def stageDurations = [:]
// @Field def instanceDetails = [:]   // Terraform disabled for now
// Uses Date instead of System.nanoTime()/currentTimeMillis() -- Jenkins'
// script security sandbox rejects raw java.lang.System static calls by
// default (needs manual admin approval in "In-process Script Approval"),
// and since every stage goes through this function, that rejection aborted
// the ENTIRE pipeline on the very first stage. Date's instance methods
// don't need that approval.
def timedStage(String name, Closure body) {
    def started = new Date().time
    try {
        body()
    } finally {
        stageDurations[name] = String.format('%.1fs', (new Date().time - started) / 1000.0)
    }
}

pipeline {
    agent any

    // Terraform / EC2 parameters: disabled for now (re-enable together with the Terraform stage below).
//     parameters {
//         choice(
//             name: 'INFRA_ACTION',
//             choices: ['BUILD', 'DESTROY'],
//             description: 'BUILD provisions/updates the demo EC2 instance and deploys the application. DESTROY removes the Terraform-managed demo EC2 instance and skips deployment.'
//         )
//         string(
//             name: 'SERVER_NUMBER',
//             defaultValue: '1',
//             trim: true,
//             description: 'Stable server number used for the generated key pair and PEM filename.'
//         )
//     }

    environment {
        REGISTRY        = 'docker.io/gurlx'
        IMAGE_TAG       = "${env.BUILD_NUMBER}"
        SERVICES        = 'frontend api-gateway user-service product-service order-service cart-service inventory-service payment-service notification-service review-service auth-service shipping-service search-service analytics-service'
        DEPLOY_HOST     = '15.134.243.64'
        DEPLOY_USER     = 'ubuntu'
        DEPLOY_PATH     = '/var/www/html/microservices-devops.app/devops-microservices-demo'
        DOMAIN            = 'learning.run.place'
        LETSENCRYPT_EMAIL = 'gurpiyar656@gmail.com'
        // Accounts that get the admin role when they sign in (comma-separated usernames; not a secret).
        ADMIN_USERNAMES   = 'guri59'
    }

    options {
        disableConcurrentBuilds()
        timestamps()
        // The 'Checkout' stage below does the only checkout. Without this, Jenkins runs its
        // own checkout first; if that fails, the post steps run without a workspace and
        // every `sh` there fails with "Required context class hudson.FilePath is missing".
        skipDefaultCheckout(true)
    }

    stages {

        stage('Checkout') {
            steps {
                script {
                    timedStage('Checkout') {
                        // Earlier Terraform runs (container running as root) left root-owned
                        // files in terraform/.terraform that the jenkins user cannot delete,
                        // which made the git checkout fail with "Failed to delete workspace".
                        // Remove them through the Docker socket with a short-lived root container.
                        // The provider cache is deleted (it can be downloaded again); any Terraform
                        // state is moved to /var/jenkins_home/terraform-state-backup instead.
                        sh '''
                            TF="$WORKSPACE/terraform"
                            if [ -e "$TF/.terraform" ] || ls "$TF"/terraform.tfstate* >/dev/null 2>&1; then
                              docker run --rm -v jenkins_home:/var/jenkins_home -e TF="$TF" alpine:3 sh -c '
                                BACKUP=/var/jenkins_home/terraform-state-backup
                                mkdir -p "$BACKUP"
                                for f in "$TF"/terraform.tfstate*; do
                                  [ -e "$f" ] && mv "$f" "$BACKUP/$(date +%Y%m%d-%H%M%S)-$(basename "$f")"
                                done
                                rm -rf "$TF/.terraform" "$TF/.terraform.lock.hcl"
                                chown -R 1000:1000 "$BACKUP"
                              '
                            fi
                        '''
                        checkout scm
                    }
                }
            }
        }

        // Unit/API tests with coverage (Jest + supertest, see ./tests). Runs in a node container
        // through the host Docker daemon, as the jenkins user so no root-owned files are left in
        // the workspace. A failing test stops the build; coverage/lcov.info feeds SonarQube.
        stage('Unit tests') {
            steps {
                script {
                    timedStage('Unit tests') {
                        sh '''
                            docker run --rm \
                              --user "$(id -u):$(id -g)" \
                              -e HOME=/tmp -e CI=true \
                              -v jenkins_home:/var/jenkins_home \
                              -w "$WORKSPACE" \
                              node:20-alpine \
                              sh -c 'npm ci --no-audit --no-fund && npm test'
                        '''
                    }
                }
            }
        }

        // SonarQube is a blocking gate: a scanner error (e.g. invalid token) or a failed
        // quality gate turns the build red and stops it before images are built or deployed.
        stage('SonarQube Analysis') {
            steps {
                script {
                    timedStage('SonarQube Analysis') {
                        // The scanner runs in its own container (like the unit tests), NOT inside the
                        // jenkins container. The analysis needs ~1.7 GB (scanner JVM + the JS analyzer's
                        // Node.js process). Inside jenkins' 2000m cgroup, next to Jenkins' own JVM, that
                        // got the whole jenkins container OOM-killed and restarted, and the build hung
                        // (#89 heap OOM, #90 "Resuming build after Jenkins restart"). In a separate
                        // container an out-of-memory only fails this stage; Jenkins keeps running.
                        //   --network container:jenkins  same network as Jenkins, so SONAR_HOST_URL
                        //                                (http://sonarqube:9000/sonar) resolves.
                        //   -e SONAR_TOKEN/SONAR_HOST_URL passed by name: the token is not on a command line.
                        //   SONAR_USER_HOME on jenkins_home caches the analyzer plugins between builds.
                        //   javaOpts / node.maxspace keep the engine JVM and Node.js heaps at 512 MB each.
                        withSonarQubeEnv('SonarQube') {
                            withCredentials([string(credentialsId: 'sonarqube-token', variable: 'SONAR_TOKEN')]) {
                                sh """
                                    docker run --rm \
                                      --user "\$(id -u):\$(id -g)" \
                                      --memory 2g --memory-swap 3g \
                                      --network container:jenkins \
                                      -e SONAR_TOKEN -e SONAR_HOST_URL \
                                      -e SONAR_USER_HOME=/var/jenkins_home/.sonar-scanner-docker \
                                      -v jenkins_home:/var/jenkins_home \
                                      -w "\$WORKSPACE" \
                                      sonarsource/sonar-scanner-cli:12.5.0.4351_8.5.0 \
                                      sonar-scanner \
                                        -Dsonar.projectBaseDir="\$WORKSPACE" \
                                        -Dsonar.working.directory="\$WORKSPACE/.scannerwork" \
                                        -Dsonar.scanner.javaOpts=-Xmx512m \
                                        -Dsonar.javascript.node.maxspace=512 \
                                        -Dsonar.projectKey=devops-microservices-demo \
                                        -Dsonar.projectName='DevOps Microservices Demo' \
                                        -Dsonar.projectVersion=${IMAGE_TAG} \
                                        -Dsonar.sources=services \
                                        '-Dsonar.exclusions=**/node_modules/**,**/package-lock.json' \
                                        -Dsonar.tests=tests \
                                        -Dsonar.javascript.lcov.reportPaths=coverage/lcov.info \
                                        -Dsonar.coverage.exclusions=services/frontend/**,services/api-gateway/openapi.js
                                """
                            }
                        }
                    }
                }
            }
        }

        stage('Quality Gate') {
            steps {
                script {
                    timedStage('Quality Gate') {
                        // Waits for SonarQube to finish processing the analysis above. Needs the
                        // SonarQube webhook to Jenkins (Administration > Configuration > Webhooks,
                        // URL http://jenkins:8080/sonarqube-webhook/); without it this times out.
                        timeout(time: 5, unit: 'MINUTES') {
                            def qg = waitForQualityGate abortPipeline: false
                            echo "SonarQube quality gate: ${qg.status}"
                            if (qg.status != 'OK') {
                                error("SonarQube quality gate ${qg.status}: see ${env.SONAR_HOST_URL ?: 'SonarQube'} project devops-microservices-demo for the failing conditions.")
                            }
                        }
                    }
                }
            }
        }

        stage('Build images') {
            // when { expression { params.INFRA_ACTION == 'BUILD' } }   // Terraform disabled for now
            steps {
                script {
                    timedStage('Build images') {
                        SERVICES.split(' ').each { svc ->
                            // Context is ./services so images can include the shared helpers in services/shared.
                            // --pull + APK_REFRESH (changes daily): without them Docker reuses the cached `apk upgrade` layer from
                            // an earlier build, so new Alpine fixes (e.g. busybox CVEs in build #94) never reach the image and Trivy fails.
                            sh "docker build --pull --build-arg APK_REFRESH=\$(date +%Y%m%d) -f ./services/${svc}/Dockerfile -t ${REGISTRY}/${svc}:${IMAGE_TAG} -t ${REGISTRY}/${svc}:latest ./services"
                        }
                    }
                }
            }
        }

        // Scans every freshly built image for fixable HIGH/CRITICAL vulnerabilities before anything is
        // pushed. Trivy runs in a container through the host Docker socket (it reads the local images
        // from the daemon). A table report per image is written to trivy-reports/<svc>.txt by the
        // jenkins user (stdout redirect), so no root-owned files end up in the workspace, and is
        // archived even when the scan fails. Accepted exceptions go into .trivyignore (with a reason
        // and an expiry date). Unfixed CVEs are ignored because nobody can act on them yet.
        stage('Trivy image scan') {
            steps {
                script {
                    timedStage('Trivy image scan') {
                        try {
                            sh '''
                                set -u
                                mkdir -p trivy-reports
                                touch .trivyignore
                                failed=""
                                for svc in $SERVICES; do
                                  echo "=== Trivy: $REGISTRY/$svc:$IMAGE_TAG ==="
                                  rc=0
                                  docker run --rm \
                                    -v /var/run/docker.sock:/var/run/docker.sock \
                                    -v trivy-cache:/root/.cache/ \
                                    -v jenkins_home:/var/jenkins_home \
                                    aquasec/trivy:0.77.0 image \
                                      --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed \
                                      --ignorefile "$WORKSPACE/.trivyignore" \
                                      --exit-code 1 --no-progress \
                                      "$REGISTRY/$svc:$IMAGE_TAG" > "trivy-reports/$svc.txt" || rc=$?
                                  cat "trivy-reports/$svc.txt"
                                  if [ "$rc" -ne 0 ]; then failed="$failed $svc"; fi
                                done
                                if [ -n "$failed" ]; then
                                  echo "Trivy found fixable HIGH/CRITICAL vulnerabilities (or failed) in:$failed"
                                  exit 1
                                fi
                            '''
                        } finally {
                            archiveArtifacts artifacts: 'trivy-reports/*.txt', allowEmptyArchive: true
                        }
                    }
                }
            }
        }
        stage('Push images') {
            // when { expression { params.INFRA_ACTION == 'BUILD' } }   // Terraform disabled for now
            steps {
                script {
                    timedStage('Push images') {
                        withCredentials([usernamePassword(
                            credentialsId: 'dockerhub-credentials',
                            usernameVariable: 'DOCKER_USER',
                            passwordVariable: 'DOCKER_PASS'
                        )]) {
                            sh 'echo "$DOCKER_PASS" | docker login -u "$DOCKER_USER" --password-stdin'
                            SERVICES.split(' ').each { svc ->
                                sh "docker push ${REGISTRY}/${svc}:${IMAGE_TAG}"
                                sh "docker push ${REGISTRY}/${svc}:latest"
                            }
                        }
                    }
                }
            }
        }

        stage('Deploy to server') {
            // when { expression { params.INFRA_ACTION == 'BUILD' } }   // Terraform disabled for now
            steps {
                script {
                    timedStage('Deploy to server') {
                        // Secrets come from Jenkins credentials (Secret text):
                        //   postgres-password -- database password (letters/digits only, it goes into a URL)
                        //   jwt-secret        -- signing key for session tokens (32+ random characters)
                        // They are written to a 0600 .env file on the server and never put on a
                        // command line. The sh block is single-quoted so Groovy does not interpolate
                        // them into the script (which would also leak them into the build log).
                        sshagent(credentials: ['deploy-server-ssh-key']) {
                            withCredentials([
                                string(credentialsId: 'postgres-password', variable: 'POSTGRES_PASSWORD'),
                                string(credentialsId: 'jwt-secret', variable: 'JWT_SECRET'),
                            ]) {
                                sh '''
                                    set -eu
                                    SSH_OPTS="-o StrictHostKeyChecking=no"
                                    TARGET="$DEPLOY_USER@$DEPLOY_HOST"
                                    umask 077
                                    {
                                      echo "REGISTRY=$REGISTRY"
                                      echo "IMAGE_TAG=$IMAGE_TAG"
                                      echo "DOMAIN=$DOMAIN"
                                      echo "LETSENCRYPT_EMAIL=$LETSENCRYPT_EMAIL"
                                      echo "POSTGRES_PASSWORD=$POSTGRES_PASSWORD"
                                      echo "JWT_SECRET=$JWT_SECRET"
                                      echo "ADMIN_USERNAMES=$ADMIN_USERNAMES"
                                    } > deploy.env
                                    trap 'rm -f deploy.env' EXIT

                                    ssh $SSH_OPTS "$TARGET" "mkdir -p '$DEPLOY_PATH/logs' '$DEPLOY_PATH/data/postgres'"
                                    scp $SSH_OPTS docker-compose.prod.yml "$TARGET:$DEPLOY_PATH/docker-compose.yml"
                                    scp $SSH_OPTS deploy.env "$TARGET:$DEPLOY_PATH/.env"
                                    scp $SSH_OPTS scripts/wait-healthy.sh "$TARGET:$DEPLOY_PATH/wait-healthy.sh"
                                    ssh $SSH_OPTS "$TARGET" "cd '$DEPLOY_PATH' && chmod 600 .env && chmod 755 wait-healthy.sh && \
                                        docker compose pull && \
                                        docker compose up -d --remove-orphans && \
                                        docker image prune -f && \
                                        docker compose ps"
                                    # Post-deploy check on the server: every container running and healthy
                                    # (max 180 s), then the site answers through the frontend container.
                                    # On failure the script prints `docker compose ps` and recent logs and exits 1.
                                    ssh $SSH_OPTS "$TARGET" "cd '$DEPLOY_PATH' && ./wait-healthy.sh 180 5"
                                '''
                            }
                        }
                    }
                }
            }
        }

        // ---- Terraform stage: disabled for now. Uncomment (with the parameters block) to re-enable. ----
//         // Demo only: on a successful build, provision exactly one EC2
//         // instance via Terraform. Not an auto-scaler -- proves Jenkins can
//         // drive infrastructure-as-code. Placed last so it only runs once
//         // everything before it (build/push/deploy) has already succeeded.
//         //
//         // Docker-outside-of-Docker gotcha: `docker run` here talks to the
//         // HOST's docker daemon (via the mounted socket), so -v sources must
//         // be paths that exist on the HOST, not inside this Jenkins
//         // container. jenkins_home is a named volume, not literally a host
//         // folder at /var/jenkins_home -- so we mount the volume BY NAME
//         // (which Docker resolves correctly regardless of container) rather
//         // than reusing the in-container path string, which would silently
//         // bind an empty, newly-created host directory instead.
//         stage('Manage demo EC2 instance (Terraform)') {
//             steps {
//                 sh """
//                     docker run --rm -v jenkins_home:/var/jenkins_home -w ${WORKSPACE}/terraform hashicorp/terraform:latest init -input=false
//                 """
//                 script {
//                     if (!(params.SERVER_NUMBER ==~ /[0-9]+/)) {
//                         error('SERVER_NUMBER must contain digits only.')
//                     }
//                     timedStage('Manage demo EC2 instance (Terraform)') {
//                         if (params.INFRA_ACTION == 'DESTROY') {
//                             sh """
//                                 docker run --rm -v jenkins_home:/var/jenkins_home -w ${WORKSPACE}/terraform hashicorp/terraform:latest destroy -auto-approve -input=false -var=build_number=${BUILD_NUMBER} -var=server_number=${params.SERVER_NUMBER}
//                             """
//                         } else {
//                             // -replace forces these three to be destroyed and recreated on
//                             // EVERY build, regardless of whether their config changed --
//                             // that's what makes each build's PEM genuinely new (AWS ties an
//                             // SSH key to instance launch; there's no way to rotate the key
//                             // on a running instance without relaunching it). This is a
//                             // deliberate tradeoff: you get a fresh key every time, at the
//                             // cost of losing the "same instance persists" behavior and a
//                             // slower build (full instance boot each run).
//                             sh """
//                                 docker run --rm -v jenkins_home:/var/jenkins_home -w ${WORKSPACE}/terraform hashicorp/terraform:latest apply -auto-approve -input=false -replace=tls_private_key.demo -replace=aws_key_pair.demo -replace=aws_instance.demo -var=build_number=${BUILD_NUMBER} -var=server_number=${params.SERVER_NUMBER}
//                                 docker run --rm -v jenkins_home:/var/jenkins_home -w ${WORKSPACE}/terraform hashicorp/terraform:latest output -raw private_key_pem > terraform/server-${params.SERVER_NUMBER}-build-${BUILD_NUMBER}.pem
//                             """
//                             // Individual -raw calls instead of parsing `terraform output -json`
//                             // with a Groovy JSON library -- Jenkins' script sandbox rejects
//                             // `new groovy.json.JsonSlurperClassic()` (needs manual admin
//                             // approval), so this avoids that dependency entirely.
//                             def tfOutput = { String name ->
//                                 sh(
//                                     returnStdout: true,
//                                     script: "docker run --rm -v jenkins_home:/var/jenkins_home -w ${WORKSPACE}/terraform hashicorp/terraform:latest output -raw ${name}"
//                                 ).trim()
//                             }
//                             instanceDetails = [
//                                 instance_id:       [value: tfOutput('instance_id')],
//                                 public_ip:         [value: tfOutput('public_ip')],
//                                 private_ip:        [value: tfOutput('private_ip')],
//                                 availability_zone: [value: tfOutput('availability_zone')],
//                                 key_name:          [value: tfOutput('key_name')],
//                             ]
//                             sh "chmod 600 terraform/server-${params.SERVER_NUMBER}-build-${BUILD_NUMBER}.pem"
//                             archiveArtifacts artifacts: "terraform/server-${params.SERVER_NUMBER}-build-${BUILD_NUMBER}.pem", fingerprint: true
//                         }
//                     }
//                 }
//             }
//         }
    }

    post {
        success {
            echo "Deployed build ${IMAGE_TAG} to ${DOMAIN}. Stage durations: ${stageDurations}"
            notifyGoogleChat("""✅ *${JOB_NAME}* build #${BUILD_NUMBER} deployed to https://${DOMAIN}.
Stage durations: ${stageDurations}
<${BUILD_URL}|View build>""")
        }
        // Previous success handler with the Terraform/EC2 details, disabled for now:
//         success {
//             script {
//                 if (params.INFRA_ACTION == 'DESTROY') {
//                     echo "Demo EC2 instance destroyed (build ${IMAGE_TAG}). Stage durations: ${stageDurations}"
//                     notifyGoogleChat("""⚠️ *${JOB_NAME}* build #${BUILD_NUMBER}: EC2 server #${params.SERVER_NUMBER} destroyed.
// Stage durations: ${stageDurations}
// <${BUILD_URL}|View build>""")
//                 } else {
//                     def details = [
//                         id: instanceDetails.instance_id?.value ?: 'n/a',
//                         publicIp: instanceDetails.public_ip?.value ?: 'n/a',
//                         privateIp: instanceDetails.private_ip?.value ?: 'n/a',
//                         zone: instanceDetails.availability_zone?.value ?: 'n/a',
//                         key: instanceDetails.key_name?.value ?: "jenkins-demo-server-${params.SERVER_NUMBER}",
//                         pem: "${BUILD_URL}artifact/terraform/server-${params.SERVER_NUMBER}-build-${BUILD_NUMBER}.pem"
//                     ]
//                     echo "Deployed build ${IMAGE_TAG}. Instance: ${details}. Stage durations: ${stageDurations}"
//                     notifyGoogleChat("""✅ *${JOB_NAME}* build #${BUILD_NUMBER} succeeded.
// Instance: ${details.id}
// Public IP: ${details.publicIp}
// Private IP: ${details.privateIp}
// Availability zone: ${details.zone}
// AWS key pair: ${details.key}
// PEM: protected Jenkins artifact — ${details.pem}
// Stage durations: ${stageDurations}
// <${BUILD_URL}|View build>""")
//                 }
//             }
//         }
        failure {
            echo "Pipeline failed - deployment did not run or was interrupted."
            notifyGoogleChat("❌ *${JOB_NAME}* build #${BUILD_NUMBER} failed. <${BUILD_URL}console|View console log>")
        }
        always {
            // sh "rm -f terraform/server-${params.SERVER_NUMBER}-build-${BUILD_NUMBER}.pem || true"   // Terraform disabled for now
            sh 'docker logout || true'
        }
    }
}
