const MissingParams = (params, requiredParams) => {
    const missingParams = requiredParams.filter(param => !params[param]);
    if(missingParams.length === 0){
       return null;
    }
    return missingParams.join(', ') + ' are required';
};

export { MissingParams };