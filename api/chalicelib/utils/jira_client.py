import logging
import re
import time
from datetime import datetime
from urllib.parse import urlparse

import requests
from fastapi import HTTPException, status
from jira import JIRA
from jira.exceptions import JIRAError
from requests.auth import HTTPBasicAuth

from chalicelib.utils import ssrf

logger = logging.getLogger(__name__)
fields = "id, summary, description, creator, reporter, created, assignee, status, updated, comment, issuetype, labels"

# timeout (seconds) for the direct REST v3 calls
REQUEST_TIMEOUT = 10
# a JIRA cloud site: <site>.atlassian.net (the leading dot matters, "evilatlassian.net" must not match)
_JIRA_CLOUD_HOST = re.compile(r"[a-z0-9-]+(\.[a-z0-9-]+)*\.atlassian\.net")


def is_valid_jira_url(url) -> bool:
    """Syntactic check of a JIRA cloud URL: https://<site>.atlassian.net,
    default port, no embedded credentials."""
    try:
        p = urlparse(str(url))
        port = p.port
    except ValueError:
        return False
    if p.scheme != "https" or p.username or p.password or port not in (None, 443):
        return False
    return _JIRA_CLOUD_HOST.fullmatch((p.hostname or "").lower()) is not None


def _jira_error(e: JIRAError) -> HTTPException:
    """The upstream response body is logged by the caller, it must not be echoed to the client."""
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                         detail=f"JIRA: request failed (status {e.status_code})")


class _NoRedirectJIRA(JIRA):
    """JIRA client that never follows redirects, so a validated host
    can't bounce the request to another (internal) destination."""

    def _create_http_basic_session(self, username: str, password: str):
        super()._create_http_basic_session(username, password)
        # requests raises TooManyRedirects instead of following the first redirect
        self._session.max_redirects = 0


class JiraManager:
    retries = 0

    def __init__(self, url, username, password, project_id=None):
        if not is_valid_jira_url(url):
            raise ValueError("invalid JIRA URL")
        if not ssrf.is_public_host(urlparse(url).hostname, 443):
            raise ValueError("JIRA URL does not resolve to a public address")
        url = url.rstrip("/")
        self._config = {"JIRA_PROJECT_ID": project_id, "JIRA_URL": url, "JIRA_USERNAME": username,
                        "JIRA_PASSWORD": password}
        try:
            self._jira = _NoRedirectJIRA(url, basic_auth=(username, password), logging=True, max_retries=0,
                                         timeout=3)
        except Exception as e:
            logger.warning("!!! JIRA AUTH ERROR")
            logger.error(e)
            raise e

    def set_jira_project_id(self, project_id):
        self._config["JIRA_PROJECT_ID"] = project_id

    def get_projects(self):
        try:
            projects = self._jira.projects()
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.get_projects()
            logger.error(f"=>JIRA Exception {e.text}")
            raise _jira_error(e)
        projects_dict_list = []
        for project in projects:
            projects_dict_list.append(self.__parser_project_info(project))

        return projects_dict_list

    def get_project(self):
        try:
            project = self._jira.project(self._config['JIRA_PROJECT_ID'])
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.get_project()
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)
        return self.__parser_project_info(project)

    def get_issues(self, sql: str, offset: int = 0):
        jql = "project = " + self._config['JIRA_PROJECT_ID'] \
              + ((" AND " + sql) if sql is not None and len(sql) > 0 else "") \
              + " ORDER BY createdDate DESC"

        try:
            issues = self._jira.search_issues(jql, maxResults=1000, startAt=offset, fields=fields)
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.get_issues(sql, offset)
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)

        issue_dict_list = []
        for issue in issues:
            issue_dict_list.append(self.__parser_issue_info(issue, include_comments=False))

        # return {"total": issues.total, "issues": issue_dict_list}
        return issue_dict_list

    def get_issue(self, issue_id: str):
        try:
            # issue = self._jira.issue(issue_id)
            issue = self._jira.issue(issue_id, fields=fields)
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.get_issue(issue_id)
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)
        return self.__parser_issue_info(issue)

    def get_issue_v3(self, issue_id: str):
        try:
            url = f"{self._config['JIRA_URL']}/rest/api/3/issue/{issue_id}?fields={fields}"
            auth = HTTPBasicAuth(self._config['JIRA_USERNAME'], self._config['JIRA_PASSWORD'])
            issue = requests.get(
                url,
                headers={
                    "Accept": "application/json"
                },
                auth=auth,
                timeout=REQUEST_TIMEOUT,
                allow_redirects=False
            )
            issue.raise_for_status()
        except Exception as e:
            self.retries -= 1
            if self.retries > 0:
                time.sleep(1)
                return self.get_issue_v3(issue_id)
            logger.error(f"=>Exception {e}")
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"JIRA: get issue error")
        return self.__parser_issue_info(issue.json())

    def create_issue(self, issue_dict):
        issue_dict["project"] = {"id": self._config['JIRA_PROJECT_ID']}
        try:
            issue = self._jira.create_issue(fields=issue_dict)
            return self.__parser_issue_info(issue)
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.create_issue(issue_dict)
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)

    def close_issue(self, issue):
        try:
            # jira.transition_issue(issue, '5', assignee={'name': 'pm_user'}, resolution={'id': '3'})
            self._jira.transition_issue(issue, 'Close')
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.close_issue(issue)
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)

    def assign_issue(self, issue_id, account_id) -> bool:
        try:
            return self._jira.assign_issue(issue_id, account_id)
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.assign_issue(issue_id, account_id)
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)

    def add_comment(self, issue_id: str, comment: str):
        try:
            comment = self._jira.add_comment(issue_id, comment)
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.add_comment(issue_id, comment)
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)
        return self.__parser_comment_info(comment)

    def add_comment_v3(self, issue_id: str, comment: str):
        try:
            url = f"{self._config['JIRA_URL']}/rest/api/3/issue/{issue_id}/comment"
            auth = HTTPBasicAuth(self._config['JIRA_USERNAME'], self._config['JIRA_PASSWORD'])
            comment_response = requests.post(
                url,
                headers={
                    "Accept": "application/json"
                },
                auth=auth,
                timeout=REQUEST_TIMEOUT,
                allow_redirects=False,
                json={
                    "body": {
                        "type": "doc",
                        "version": 1,
                        "content": [
                            {
                                "type": "paragraph",
                                "content": [
                                    {
                                        "text": comment,
                                        "type": "text"
                                    }
                                ]
                            }
                        ]
                    }
                }
            )
            comment_response.raise_for_status()
        except Exception as e:
            self.retries -= 1
            if self.retries > 0:
                time.sleep(1)
                return self.add_comment_v3(issue_id, comment)
            logger.error(f"=>Exception {e}")
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"JIRA: comment error")
        return self.__parser_comment_info(comment_response.json())

    def get_comments(self, issueKey):
        try:
            comments = self._jira.comments(issueKey)
            results = []
            for c in comments:
                results.append(self.__parser_comment_info(c.raw))
            return results
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.get_comments(issueKey)
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)

    def get_meta(self):
        meta = {}
        meta['issueTypes'] = self.get_issue_types()
        meta['users'] = self.get_assignable_users()
        return meta

    def get_assignable_users(self):
        try:
            users = self._jira.search_assignable_users_for_issues(project=self._config['JIRA_PROJECT_ID'], query="*")
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.get_assignable_users()
            logger.error(f"=>Exception {e.text}")
            if e.status_code == 401:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="JIRA: 401 Unauthorized")
            raise _jira_error(e)
        users_dict = []
        for user in users:
            users_dict.append({
                'name': user.displayName,
                'email': user.emailAddress,
                'id': user.accountId,
                'avatarUrls': user.raw["avatarUrls"]
            })

        return users_dict

    def get_issue_types(self):
        try:
            types = self._jira.project(self._config['JIRA_PROJECT_ID']).issueTypes
        except JIRAError as e:
            self.retries -= 1
            if (e.status_code // 100) == 4 and self.retries > 0:
                time.sleep(1)
                return self.get_issue_types()
            logger.error(f"=>Exception {e.text}")
            raise _jira_error(e)
        types_dict = []
        for type in types:
            if not type.subtask and not type.name.lower() == "epic":
                types_dict.append({
                    'id': type.id,
                    'name': type.name,
                    'iconUrl': type.iconUrl,
                    'description': type.description
                })
        return types_dict

    def __parser_comment_info(self, comment):
        if not isinstance(comment, dict):
            comment = comment.raw

        pattern = '%Y-%m-%dT%H:%M:%S.%f%z'
        creation = datetime.strptime(comment['created'], pattern)
        # update = datetime.strptime(comment['updated'], pattern)

        return {
            'id': comment['id'],
            'author': comment['author']['accountId'],
            'message': comment['body'],
            # 'created': comment['created'],
            'createdAt': int((creation - creation.utcoffset()).timestamp() * 1000),
            # 'updated': comment['updated'],
            # 'updatedAt': int((update - update.utcoffset()).timestamp() * 1000)
        }

    @staticmethod
    def __get_closed_status(status):
        return status.lower() == "done" or status.lower() == "close" or status.lower() == "closed" or status.lower() == "finish" or status.lower() == "finished"

    def __parser_issue_info(self, issue, include_comments=True):
        results_dict = {}
        if not isinstance(issue, dict):
            raw_info = issue.raw
        else:
            raw_info = issue

        fields = raw_info['fields']
        results_dict["id"] = raw_info["id"]
        results_dict["key"] = raw_info["key"]
        # results_dict["ticketNumber"] = raw_info["key"]
        results_dict["title"] = fields["summary"]
        results_dict["description"] = fields["description"]
        results_dict["issueType"] = [fields["issuetype"]["id"]]

        # results_dict["assignee"] = None
        # results_dict["reporter"] = None

        if isinstance(fields["assignee"], dict):
            results_dict["assignees"] = [fields["assignee"]["accountId"]]
        # if isinstance(fields["reporter"], dict):
        #     results_dict["reporter"] = fields["reporter"]["accountId"]
        if isinstance(fields["creator"], dict):
            results_dict["creator"] = fields["creator"]["accountId"]

        if "comment" in fields:
            if include_comments:
                comments_dict = []
                for comment in fields["comment"]["comments"]:
                    comments_dict.append(self.__parser_comment_info(comment))

                results_dict['comments'] = comments_dict
            results_dict['commentsCount'] = fields["comment"]["total"]

        results_dict["status"] = fields["status"]['name']
        results_dict["createdAt"] = fields["created"]
        # results_dict["updated"] = fields["updated"]
        results_dict["labels"] = fields["labels"]
        results_dict["closed"] = self.__get_closed_status(fields["status"]['name'])

        return results_dict

    @staticmethod
    def __parser_project_info(project):
        results_dict = {}
        raw_info = project.raw
        results_dict["id"] = raw_info["id"]
        results_dict["name"] = raw_info["name"]
        results_dict["avatarUrls"] = raw_info["avatarUrls"]
        results_dict["description"] = raw_info["description"] if "description" in raw_info else ""

        return results_dict
