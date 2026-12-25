pipeline {
    agent any
    
    parameters {
        choice(
            name: 'BRANCH',
            choices: ['main', 'develop', 'staging', 'production'],
            description: 'Select branch to build'
        )
        string(
            name: 'DOCKER_TAG',
            defaultValue: 'latest',
            description: 'Docker image tag'
        )
        choice(
            name: 'DEPLOY',
            choices: ['yes', 'no'],
            description: 'Deploy to Kubernetes?'
        )
    }
    
    environment {
        DOCKER_HUB_CREDENTIALS = credentials('dockerhub')
        DOCKER_IMAGE = "algoroot05/algovoice-nodeapp"
        IMAGE_TAG = "${params.DOCKER_TAG}"
        IMAGE_FULL = "${DOCKER_IMAGE}:${IMAGE_TAG}"
        BUILD_TAG = "${params.BRANCH}-${BUILD_NUMBER}"
    }
    
    stages {
        stage('Checkout') {
            steps {
                script {
                    echo "Checking out branch: ${params.BRANCH}"
                    checkout([
                        $class: 'GitSCM',
                        branches: [[name: "*/${params.BRANCH}"]],
                        userRemoteConfigs: [[
                            url: 'https://github.com/algorootprod/algovox-node-server.git',
                            credentialsId: 'github'
                        ]]
                    ])
                }
            }
        }
        
        stage('Build Docker Image') {
            steps {
                script {
                    echo "Building Docker image..."
                    sh """
                        docker build -t ${IMAGE_FULL} .
                        docker tag ${IMAGE_FULL} ${DOCKER_IMAGE}:${BUILD_TAG}
                    """
                    echo "Built: ${IMAGE_FULL}"
                    echo "Tagged: ${DOCKER_IMAGE}:${BUILD_TAG}"
                }
            }
        }
        
        stage('Push to Docker Hub') {
            steps {
                script {
                    echo "Pushing to Docker Hub..."
                    sh """
                        echo \${DOCKER_HUB_CREDENTIALS_PSW} | docker login -u \${DOCKER_HUB_CREDENTIALS_USR} --password-stdin
                        docker push ${IMAGE_FULL}
                        docker push ${DOCKER_IMAGE}:${BUILD_TAG}
                        docker logout
                    """
                    echo "Pushed to Docker Hub"
                }
            }
        }
        
        stage('Deploy to Kubernetes') {
            when {
                expression { params.DEPLOY == 'yes' }
            }
            steps {
                withCredentials([file(credentialsId: 'kubeconfig-algo', variable: 'KUBECONFIG')]) {
                    echo "Deploying to Kubernetes..."
                    sh """
                        kubectl set image deployment/nodeapp \
                            nodeapp=${IMAGE_FULL} -n algo-app
                        
                        kubectl rollout restart deployment/nodeapp -n algo-app
                        kubectl rollout status deployment/nodeapp -n algo-app --timeout=5m
                        
                        echo "=== Pods Status ==="
                        kubectl get pods -n algo-app
                    """
                    echo "Deployment completed!"
                }
            }
        }
    }
    
    post {
        success {
            echo "Build Successful: ${params.BRANCH} - ${IMAGE_FULL}"
        }
        failure {
            echo "Build Failed: ${params.BRANCH} - ${IMAGE_FULL}"
        }
        always {
            sh """
                docker rmi ${IMAGE_FULL} || true
                docker rmi ${DOCKER_IMAGE}:${BUILD_TAG} || true
                docker system prune -f || true
            """
        }
    }
}
