const generator = require('@nextdriveioe/release-note-generator');
const core = require('@actions/core');
const axios = require('axios');
const github = require('@actions/github');
const yaml = require('js-yaml');
const path = require('path');

/**
 * Scoped API token 只能透過 api.atlassian.com/ex/jira/{cloudId} 呼叫,
 * 沒有指定 jira_api_url 時用 tenant_info 查 cloudId 組出 gateway URL
 */
async function resolveJiraApiUrl(jiraUrl, jiraApiUrl) {
    if (jiraApiUrl) {
        return jiraApiUrl.replace(/\/+$/, '');
    }
    const res = await axios.get(`${jiraUrl}/_edge/tenant_info`);
    return `https://api.atlassian.com/ex/jira/${res.data.cloudId}`;
}

/**
 * release-note-generator 用同一個 jira URL 打 API 和組 browse 連結,
 * 只把它的 API request 改寫到 gateway, 連結維持 site URL
 */
function routeGeneratorJiraApi(jiraUrl, jiraApiUrl) {
    const generatorDir = path.dirname(require.resolve('@nextdriveioe/release-note-generator'));
    const generatorAxios = require(require.resolve('axios', { paths: [generatorDir] }));
    generatorAxios.interceptors.request.use((config) => {
        if (config.url && config.url.startsWith(`${jiraUrl}/rest/`)) {
            config.url = jiraApiUrl + config.url.slice(jiraUrl.length);
        }
        return config;
    });
}

/**
 *
 * @param jiraUrl e.g., 'https://nextdrive.atlassian.net'
 * @param jiraApiUrl e.g., 'https://api.atlassian.com/ex/jira/{cloudId}'
 * @param jiraEmail e.g., 'jira@nextdrive.io'
 * @param jiraToken e.g., 'token of user'
 * @param projectKey e.g., 'CPO'
 * @param version e.g., 'v0.0.1800'
 * @returns {Promise<string|null>}
 */
async function getJiraReleaseUrl(jiraUrl, jiraApiUrl, jiraEmail, jiraToken, projectKey, version) {
    try {
        // Create base64 encoded credentials
        const auth = Buffer.from(`${jiraEmail}:${jiraToken}`).toString('base64');

        // Get project versions
        const response = await axios({
            method: 'GET',
            url: `${jiraApiUrl}/rest/api/3/project/${projectKey}/versions`,
            headers: {
                'Authorization': `Basic ${auth}`,
                'Accept': 'application/json'
            }
        });

        // Find the specific version
        const targetVersion = response.data.find(v => v.name === version);

        if (!targetVersion) {
            return null;
        }
        const url = `${jiraUrl}/projects/${projectKey}/versions/${targetVersion.id}`;
        core.info(url);
        return url;

    } catch (error) {
        core.setFailed(error.message);
    }
}

async function run() {
    const token = core.getInput('github_token');
    const jira = core.getInput('jira_url').replace(/\/+$/, '');
    const project = core.getInput('jira_project');
    const username = core.getInput('jira_user');
    const password = core.getInput('jira_token');
    const base_version = core.getInput('base_version');
    const current_version = core.getInput('current_version');
    const configPath = core.getInput('configuration_path');
    const label = core.getInput('github_label');

    console.info("base_version:", base_version);
    console.info("current_version:", current_version);
    console.info("project:", project);
    console.info("label:", label);

    try {
        const jiraApiUrl = await resolveJiraApiUrl(jira, core.getInput('jira_api_url'));
        console.info("jira api url:", jiraApiUrl);
        routeGeneratorJiraApi(jira, jiraApiUrl);

        const octokit = github.getOctokit(token);

        let configObject = {};
        if (configPath) {
            configObject = await loadConfigPath(octokit, configPath);
        }

        await callGithubRelease(octokit, { current_version });
        await generateReleaseNote({
            token,
            jira,
            project,
            username,
            password,
            label,
            repo: `${github.context.repo.owner}/${github.context.repo.repo}`,
            start: base_version,
            end: current_version,
            ...configObject
        })

        await syncJiraRelease({
            repo: `${github.context.repo.owner}/${github.context.repo.repo}`,
            token,
            tag: current_version,
            jira,
            username,
            password
        })

        const url = await getJiraReleaseUrl(
            jira,
            jiraApiUrl,
            username,
            password,
            project.split(',')[0],
            `${github.context.repo.repo} ${current_version}`
        );
        core.setOutput('jira_release_url', url);

    } catch (e) {
        console.error(e);
    }
}

async function loadConfigPath(octokit, configPath) {
    const response = await octokit.rest.repos.getContent({
        owner: github.context.repo.owner,
        repo: github.context.repo.repo,
        path: configPath,
        ref: github.context.sha
    });

    const configurationContent = Buffer.from(response.data.content, response.data.encoding).toString();
    return yaml.load(configurationContent);
}

async function callGithubRelease(octokit, { current_version }) {
    console.info("target_commitish", github.context.sha)
    await octokit.request(`POST /repos/${github.context.repo.owner}/${github.context.repo.repo}/releases`, {
        owner: github.context.repo.owner,
        repo: github.context.repo.repo,
        tag_name: current_version,
        name: current_version,
        target_commitish: github.context.sha
    })

    console.info("SUCCESS RELEASE VERSION: ", current_version);
}

async function generateReleaseNote(options) {
    const generateCommand = new generator.GenerateCommand()
    await generateCommand.handler(options)
}

async function syncJiraRelease(options) {
    const syncJiraReleaseCommand = new generator.SyncJiraReleaseCommand()
    await syncJiraReleaseCommand.handler(options)
}

if (require.main === module) {
    run();
}

module.exports = { resolveJiraApiUrl, routeGeneratorJiraApi, getJiraReleaseUrl };
