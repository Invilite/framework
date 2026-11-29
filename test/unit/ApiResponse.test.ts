import ApiResponse from "../../src/models/response/ApiResponse";

type SerializedError = {
    message: string,
    details: string | null,
    errorCode?: string,
};

type SerializedApiResponse = {
    errors: SerializedError[],
    fields: Record<string, unknown>,
};

function serialize(response: ApiResponse): SerializedApiResponse {
    return JSON.parse(response.getData().toString()) as SerializedApiResponse;
}

describe("ApiResponse", () => {
    it("hasErrors is false for an empty response", () => {
        const response: ApiResponse = new ApiResponse(1, "request-1");

        expect(response.hasErrors()).toBe(false);
    });

    it("hasErrors is true with a field error", () => {
        const response: ApiResponse = new ApiResponse(1, "request-1");

        response.addFieldErrors("title", {code: "too_small", message: "Too small", details: "At least 3 characters"});

        expect(response.hasErrors()).toBe(true);
    });

    it("keeps a string errorCode", () => {
        const response: ApiResponse = new ApiResponse(1, "request-1");

        response.addError({message: "x", details: null, errorCode: "not_found"});

        expect(serialize(response).errors[0].errorCode).toBe("not_found");
    });
});
